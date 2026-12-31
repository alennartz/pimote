package com.pimote.wear

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.service.notification.StatusBarNotification
import com.pimote.android.client.BuildConfig.HANDOFF_SCHEME
import com.pimote.android.auth.ManagedOAuth.Credentials
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import androidx.wear.remote.interactions.RemoteActivityHelper
import com.google.android.gms.wearable.PutDataMapRequest
import com.google.android.gms.wearable.Wearable
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.guava.await
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray

private const val CHANNEL = "conversation-alerts"
private const val TARGET = "com.pimote.android.alert"
private const val MEMBERS = "com.pimote.android.alert.members"
private const val ID = 1
private const val FLAGS = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT

internal class WatchAlerts(
    private val app: Context,
    private val acknowledge: (String) -> Unit = { token ->
        val receipt = PutDataMapRequest.create("/pimote/opened/$token")
        receipt.dataMap.putBoolean("opened", true)
        Wearable.getDataClient(app).putDataItem(receipt.asPutDataRequest().setUrgent())
    },
) {
    private val manager = app.getSystemService(NotificationManager::class.java)
    private val prefs = app.getSharedPreferences(CHANNEL, Context.MODE_PRIVATE)

    fun allowed() = manager.areNotificationsEnabled() &&
        manager.getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE

    private fun visible() = manager.activeNotifications.filter { it.notification.channelId == CHANNEL }

    @Synchronized
    fun sync(state: PhoneState) {
        val selection = state.selection
        val cards = if (selection != null && selection.access != "pending" && state.notifications && allowed()) {
            JSONArray(state.previews)
        } else JSONArray()
        val seen = prefs.getStringSet("seen", emptySet()).orEmpty()
        val current = mutableSetOf<String>()
        val displayed = mutableSetOf<String>()
        val existing = visible()
        val remainder = prefs.getStringSet("remainder", emptySet()).orEmpty().toMutableSet()
        val visibleTokens = existing.mapNotNullTo(remainder.toMutableSet()) { it.tag }
        for (item in existing) visibleTokens.addAll(item.notification.extras.getStringArrayList(MEMBERS).orEmpty())
        val previous = existing.mapNotNull { it.notification.target() }
        if (cards.length() > 0) manager.createNotificationChannel(
            NotificationChannel(CHANNEL, "Conversation alerts", NotificationManager.IMPORTANCE_DEFAULT)
        )
        for (i in 0 until cards.length()) {
            val card = cards.getJSONObject(i)
            val uri = Uri.parse(card.getString("uri"))
            val alert = ConversationAlert.parse(uri) ?: continue
            if (selection == null || !alert.matches(selection.origin, selection.profile)) continue
            val token = card.getString("token")
            val members = card.optJSONArray("members")?.let { ids -> List(ids.length()) { ids.getString(it) } }.orEmpty()
            current.add(token)
            current.addAll(members)
            if (alert.notificationId <= prefs.getLong("version:${alert.account}", -1) &&
                alert.notificationId.toString() !in prefs.getStringSet("pending:${alert.account}", emptySet()).orEmpty()
            ) continue
            val now = System.currentTimeMillis()
            val question = alert.kind == "interaction"
            // Older phones only sent the server's epoch-based notification ID.
            val sentAt = minOf(now, card.optLong("sentAt", alert.notificationId))
            val deadline = sentAt + (if (question) 12 else 2) * 3_600_000L
            val remaining = minOf(deadline, card.optLong("expiresAt", deadline)) - now
            if (remaining <= 0) continue
            // Reconnecting can update an existing card but must not replay a swipe or an old alert.
            val late = now - sentAt > (if (question) 30 else 10) * 60_000L
            if ((token in seen || late) && token !in visibleTokens) continue
            val open = Intent(app, MainActivity::class.java).setAction(Intent.ACTION_VIEW).setData(uri)
            val local = PendingIntent.getActivity(app, 0, open, FLAGS)
            val phone = Intent(app, OpenOnPhoneActivity::class.java)
                .setData(Uri.Builder().scheme(HANDOFF_SCHEME).authority("phone").appendPath(token).build())
            val transfer = Notification.Action.Builder(null, "Open on phone", PendingIntent.getActivity(app, 0, phone, FLAGS)).build()
            val body = card.getString("body")
            val builder = Notification.Builder(app, CHANNEL)
                .setSmallIcon(R.drawable.ic_pimote)
                .setContentTitle(card.getString("title"))
                .setContentText(body)
                .setStyle(Notification.BigTextStyle().bigText(body))
                .setLocalOnly(true)
                .setOnlyAlertOnce(true)
                .setTimeoutAfter(remaining)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setContentIntent(local)
                .addExtras(Bundle().apply {
                    putString(TARGET, uri.toString())
                    if (members.isNotEmpty()) putStringArrayList(MEMBERS, members.filterTo(arrayListOf()) {
                        it !in seen || it in visibleTokens
                    })
                })
                .addAction(Notification.Action.Builder(null, "Open on watch", local).build())
                .addAction(transfer)
            if (card.optBoolean("summary") || token in visibleTokens || (alert.kind == "idle" && previous.any {
                    it.kind == "idle" && it.conversationId == alert.conversationId
                })) builder.setGroup("updates").setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY)
            manager.notify(token, ID, builder.build())
            displayed.add(token)
            remainder.remove(token)
            remainder.removeAll(members.toSet())
        }
        existing.filterNot { it.tag in displayed }.forEach { manager.cancel(it.tag, ID) }
        prefs.edit().putStringSet("seen", current).putStringSet("remainder", remainder.intersect(current)).apply()
    }

    private fun Notification.target() = extras.getString(TARGET)?.let { ConversationAlert.parse(Uri.parse(it)) }

    @Synchronized
    fun reconcile(credentials: Credentials, version: Long, pending: Set<Long>) {
        // The authenticated watch queue may resolve an alert before its phone preview arrives.
        val account = ConversationAlert.accountFor(credentials)
        if (version <= prefs.getLong("version:$account", -1)) return
        prefs.edit().putLong("version:$account", version)
            .putStringSet("pending:$account", pending.mapTo(mutableSetOf()) { it.toString() }).apply()
        for (card in visible()) {
            val target = card.notification.target() ?: continue
            if (target.account == account && target.notificationId <= version && target.notificationId !in pending) {
                clear(card)
            }
        }
    }

    // Only a live, authenticated queue can confirm that this exact alert actually opened.
    @Synchronized
    fun opened(alert: ConversationAlert) {
        val card = visible().singleOrNull { it.notification.target() == alert } ?: return
        clear(card)
    }

    private fun clear(card: StatusBarNotification) {
        val token = card.tag ?: return
        // Resolving the target, unlike a swipe, leaves the other summary members visible
        // until the phone sends the ungrouped previews.
        val others = card.notification.extras.getStringArrayList(MEMBERS).orEmpty() - token
        if (others.isNotEmpty()) {
            val remainder = prefs.getStringSet("remainder", emptySet()).orEmpty() + others
            prefs.edit().putStringSet("remainder", remainder).apply()
        }
        manager.cancel(token, ID)
        acknowledge(token)
    }
}

class OpenOnPhoneActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        lifecycleScope.launch {
            val opened = try {
                withTimeoutOrNull(8_000) {
                    val target = Intent(Intent.ACTION_VIEW, intent.data).addCategory(Intent.CATEGORY_BROWSABLE)
                    RemoteActivityHelper(applicationContext, ContextCompat.getMainExecutor(this@OpenOnPhoneActivity))
                        .startRemoteActivity(target, null).await()
                    true
                } == true
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                false
            }
            if (!opened) Toast.makeText(applicationContext, "Check your phone connection.", Toast.LENGTH_LONG).show()
            finish()
        }
    }
}
