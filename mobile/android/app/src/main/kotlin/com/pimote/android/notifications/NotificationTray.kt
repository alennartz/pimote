package com.pimote.android.notifications

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.annotation.MainThread
import androidx.core.app.NotificationCompat
import com.pimote.android.R
import com.pimote.android.app.MainActivity
import com.pimote.android.app.PhoneTarget
import com.pimote.android.app.pimoteContainer
import com.pimote.android.client.BuildConfig.HANDOFF_SCHEME
import com.pimote.android.settings.Settings
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import okio.ByteString.Companion.encodeUtf8
import org.json.JSONArray
import org.json.JSONObject

private const val CHANNEL = "conversation-alerts"
private const val CARD_ID = 1
private const val MEMBERS = "com.pimote.android.alerts.MEMBERS"
private const val SERVER = "com.pimote.android.alerts.SERVER"
private const val OPEN = "com.pimote.android.alerts.OPEN"
private const val WATCH = "com.pimote.android.alerts.WATCH"
private const val FLAGS = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT

/** Main-thread delivery serializes pushes, snapshot changes and locally initiated removals. */
@MainThread
class NotificationTray(
    context: Context,
    private val trustedBrowserVisible: (serverId: String, conversationId: String) -> Boolean = { _, _ -> false },
) {
    private val app = context.applicationContext
    private val manager = checkNotNull(app.getSystemService(NotificationManager::class.java))
    private val history = app.getSharedPreferences(CHANNEL, Context.MODE_PRIVATE)

    private val displayed = mutableMapOf<String, AlertCard>()
    private val servers = MutableStateFlow<Set<String>>(emptySet())
    internal val visibleServers = servers.asStateFlow()

    // System timeouts and swipes can happen without a callback, even while the process is alive.
    internal fun refresh() {
        displayed.clear()
        val now = System.currentTimeMillis()
        for (item in manager.activeNotifications) {
            val tag = item.tag ?: continue
            if (item.notification.channelId != CHANNEL) continue
            val extras = item.notification.extras
            val server = extras.getString(SERVER) ?: continue
            val members = extras.getString(MEMBERS) ?: continue
            val label = extras.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString().orEmpty()
            val data = JSONArray(members)
            val alerts = List(data.length()) { ConversationAlert.restore(data.getJSONObject(it)) }
            displayed[tag] = AlertCard(server, label, alerts)
        }
        for ((server, cards) in displayed.values.groupBy { it.serverId }) {
            val snapshot = readHistory(server)
            val alerts = cards.flatMap { it.members }
            val live = alerts.filter { it.expiresAt > now && snapshot.keepVisible(it.key) }
            if (live.size != alerts.size) render(server, cards.first().label, live)
        }
        publishCards()
    }

    private var watchServer: String? = null
    private val cards = MutableStateFlow<List<AlertCard>>(emptyList())
    internal val watchCards = cards.asStateFlow()

    internal fun routeToWatch(server: String?) {
        refresh()
        val previous = watchServer
        watchServer = server
        if (previous != server && manager.areNotificationsEnabled()) {
            for ((tag, card) in displayed) {
                if ((card.serverId == previous || card.serverId == server) && card.latest.key.reason != "download") {
                    manager.notify(tag, CARD_ID, notification(card, silent = true))
                }
            }
        }
        publishCards()
    }

    private fun publishCards() {
        servers.value = displayed.values.mapTo(mutableSetOf()) { it.serverId }
        cards.value = displayed.values.filter { it.serverId == watchServer && it.latest.key.reason != "download" }
    }

    internal fun openedOnWatch(token: String) {
        refresh()
        val card = displayed.values.firstOrNull { card ->
            card.members.any { it.token == token && it.key.reason != "download" }
        } ?: return
        remove(card, setOf(token))
    }

    private fun readHistory(id: String) = NotificationHistory.decode(history.getString(id, null))

    fun receive(config: Settings.Config, payload: JSONObject) {
        if (!config.notifications || payload.opt("user") != config.user) return
        val alert = payload.takeUnless { it.opt("type") == "notification_sync" }
        update(config, payload.optJSONObject("state"), alert)
    }

    fun reconcile(config: Settings.Config, state: JSONObject) {
        if (!config.notifications || state.opt("user") != config.user) return
        update(config, state, null)
    }

    private fun update(config: Settings.Config, state: JSONObject?, payload: JSONObject?) {
        val server = config.id
        val previous = readHistory(server)
        val snapshot = state?.let(previous::reconcile)
        val key = payload?.let(AlertKey::parse)?.takeIf { (snapshot ?: previous).accepts(it) }
        if (snapshot == null && key == null) return

        refresh()
        val visible = entries(server)
        val current = snapshot?.replacing(visible) ?: previous
        val next = key?.let(current::record) ?: current
        history.edit().putString(server, next.encode()).apply()

        val remaining = visible.filter { next.keepVisible(it.key) }
        val incoming = if (payload != null && key != null && !trustedBrowserVisible(server, key.conversation)) {
            ConversationAlert.fromPush(payload, key, System.currentTimeMillis())
        } else null
        val replacing = key?.idle == true && (key in current.replacements ||
            visible.any { it.key.idle && it.key.conversation == key.conversation })
        render(server, config.label, remaining + listOfNotNull(incoming), incoming?.token?.takeUnless { replacing })
    }

    fun clear(serverId: String) {
        refresh()
        history.edit().remove(serverId).apply()
        render(serverId, "", emptyList())
    }

    // MainActivity is exported. Treat its intent as an opaque, single-use reference to a
    // displayed item, never as a source of server, conversation or download destinations.
    internal fun consume(intent: Intent, servers: List<Settings.Config>): PhoneTarget? {
        val (card, selected) = when (intent.action) {
            OPEN -> lookup(intent)
            Intent.ACTION_VIEW -> {
                val uri = intent.data ?: return null
                if (uri.scheme != HANDOFF_SCHEME || uri.encodedAuthority != "phone" ||
                    uri.query != null || uri.fragment != null) return null
                val token = uri.pathSegments.singleOrNull() ?: return null
                lookup(Intent().setData(Uri.fromParts("pimote-alert", token, null)))
                    ?.takeUnless { it.second.key.reason == "download" }
            }
            else -> null
        } ?: return null
        val server = servers.singleOrNull { it.id == card.serverId && it.notifications } ?: return null
        val url = Uri.parse(server.pimoteOrigin).buildUpon().path("/")
            .appendQueryParameter("notificationUser", server.user)
            .appendQueryParameter("conversationId", selected.key.conversation)
            .appendQueryParameter("workspacePath", selected.path)
        if (selected.key.reason == "download") url.appendQueryParameter("openDownloads", "true")
        remove(card, setOf(selected.token))
        return PhoneTarget(card.serverId, url.build())
    }

    internal fun watchTarget(intent: Intent, servers: List<Settings.Config>): Intent? {
        if (intent.action != WATCH) return null
        val (card, selected) = lookup(intent) ?: return null
        val config = servers.singleOrNull { it.id == card.serverId && it.notifications } ?: return null
        if (selected.key.reason == "download") return null
        return watchIntent(config, selected.key)
    }

    private fun lookup(intent: Intent): Pair<AlertCard, ConversationAlert>? {
        val destination = intent.data ?: return null
        refresh()
        for (card in displayed.values) {
            val member = card.members.find { it.destination == destination } ?: continue
            return card to member
        }
        return null
    }

    internal fun dismiss(intent: Intent) {
        val tokens = intent.getStringArrayExtra(MEMBERS)?.toSet() ?: return
        refresh()
        val card = displayed.values.find { it.members.any { member -> member.token in tokens } } ?: return
        remove(card, tokens)
    }

    private fun remove(card: AlertCard, tokens: Set<String>) {
        render(card.serverId, card.label, entries(card.serverId).filterNot { it.token in tokens })
    }

    private fun entries(server: String) = displayed.values.filter { it.serverId == server }.flatMap { it.members }

    private fun render(server: String, label: String, entries: List<ConversationAlert>, alert: String? = null) {
        val next = AlertCard.group(server, label, entries).associateBy { it.tag }
        val removed = displayed.filter { (tag, card) -> card.serverId == server && tag !in next }
        for (tag in removed.keys) {
            manager.cancel(tag, CARD_ID)
            displayed.remove(tag)
        }
        val changed = next.filter { (tag, card) -> displayed[tag] != card }
        if (changed.isEmpty() || !manager.areNotificationsEnabled()) {
            if (removed.isNotEmpty()) publishCards()
            return
        }
        if (Build.VERSION.SDK_INT >= 33 &&
            app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "Conversation alerts", NotificationManager.IMPORTANCE_DEFAULT))
        if (manager.getNotificationChannel(CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE) return
        for ((tag, card) in changed) {
            val silent = card.summary || card.latest.token != alert
            manager.notify(tag, CARD_ID, notification(card, silent))
            displayed[tag] = card
        }
        publishCards()
    }

    private fun notification(card: AlertCard, silent: Boolean): Notification {
        val target = card.latest.destination
        val phone = Intent(app, MainActivity::class.java).setAction(OPEN).setData(target)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val members = card.members.map { it.token }.toTypedArray()
        val swipe = Intent(app, NotificationDismissReceiver::class.java)
            .setData(Uri.fromParts("dismiss", members.joinToString().encodeUtf8().sha256().hex(), null))
            .putExtra(MEMBERS, members)
        val builder = NotificationCompat.Builder(app, CHANNEL)
            .setSmallIcon(R.drawable.ic_pimote)
            .setTimeoutAfter((card.expiresAt - System.currentTimeMillis()).coerceAtLeast(1))
            .setContentTitle(card.title)
            .setContentText(card.body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(card.body))
            .setSubText(card.label)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setSilent(silent)
            .setContentIntent(PendingIntent.getActivity(app, 0, phone, FLAGS))
            .setDeleteIntent(PendingIntent.getBroadcast(app, 0, swipe, FLAGS))
            .addExtras(Bundle().apply {
                putString(SERVER, card.serverId)
                putString(MEMBERS, JSONArray(card.members.map { it.json() }).toString())
            })
        if (card.serverId == watchServer && card.latest.key.reason != "download") {
            val watch = Intent(app, OpenOnWatchActivity::class.java).setAction(WATCH).setData(target)
            val action = NotificationCompat.Action.Builder(
                R.drawable.ic_chat_bubble_outlined, "Open on watch", PendingIntent.getActivity(app, 0, watch, FLAGS),
            ).build()
            builder.setLocalOnly(true).addAction(action)
        }
        return builder.build()
    }
}

private val ConversationAlert.destination: Uri get() = Uri.fromParts("pimote-alert", token, null)

private val AlertCard.tag: String get() {
    val key = when {
        summary -> "workspace:${latest.path}"
        latest.key.idle -> "idle:${latest.key.conversation}"
        else -> "item:${latest.key.id}"
    }
    return "$serverId:$key".encodeUtf8().sha256().hex()
}

class NotificationDismissReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        context.pimoteContainer.tray.dismiss(intent)
    }
}
