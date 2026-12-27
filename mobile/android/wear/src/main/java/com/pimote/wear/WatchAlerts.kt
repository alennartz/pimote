package com.pimote.wear

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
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

private const val CHANNEL = "session-alerts"
private const val TARGET = "com.pimote.android.alert"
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
        val existing = visible()
        val previous = existing.mapNotNull { it.notification.target() }
        if (cards.length() > 0) manager.createNotificationChannel(
            NotificationChannel(CHANNEL, "Session alerts", NotificationManager.IMPORTANCE_DEFAULT)
        )
        for (i in 0 until cards.length()) {
            val card = cards.getJSONObject(i)
            val uri = Uri.parse(card.getString("uri"))
            val alert = SessionAlert.parse(uri) ?: continue
            if (selection == null || !alert.matches(selection.origin, selection.profile)) continue
            val token = card.getString("token")
            current.add(token)
            // A swipe removes the local card, not its server-side decision. Don't resurrect it on refresh.
            if (token in seen || existing.any { it.tag == token }) continue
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
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setContentIntent(local)
                .addExtras(Bundle().apply { putString(TARGET, uri.toString()) })
                .addAction(Notification.Action.Builder(null, "Open on watch", local).build())
                .addAction(transfer)
            if (card.optBoolean("summary") || (alert.kind == "idle" && previous.any {
                    it.kind == "idle" && it.sessionId == alert.sessionId
                })) builder.setGroup("updates").setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY)
            manager.notify(token, ID, builder.build())
        }
        existing.filterNot { it.tag in current }.forEach { manager.cancel(it.tag, ID) }
        prefs.edit().putStringSet("seen", current).apply()
    }

    private fun Notification.target() = extras.getString(TARGET)?.let { SessionAlert.parse(Uri.parse(it)) }

    @Synchronized
    fun reconcile(credentials: Credentials, version: Long, pending: Set<Long>) {
        for (card in visible()) {
            val target = card.notification.target() ?: continue
            if (target.matches(credentials) && target.notificationId <= version && target.notificationId !in pending) {
                card.tag?.let(::clear)
            }
        }
    }

    // Only a live, authenticated queue can confirm that this exact alert actually opened.
    @Synchronized
    fun opened(alert: SessionAlert) {
        val card = visible().singleOrNull { it.notification.target() == alert } ?: return
        card.tag?.let(::clear)
    }

    private fun clear(token: String) {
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
