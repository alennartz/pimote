package com.pimote.android.call

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import com.pimote.android.app.pimoteContainer
import com.pimote.android.telephony.CallPresentation
import com.pimote.android.ui.call.InCallActivity
import com.pimote.android.util.L
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.launch

/** Keeps a CallStyle notification and its hang-up action available for the life of a call. */
class CallForegroundService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var updates: Job? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val container = pimoteContainer
        val call = container.dialer.currentCall
        when {
            call == null -> stopForegroundAndSelf()
            intent?.action == ACTION_HANGUP -> {
                if (intent.getStringExtra(EXTRA_CALL_ID) == call.id) container.callController.endCurrentCall()
            }
            else -> try {
                startOngoingCall(call)
            } catch (e: RuntimeException) {
                L.w("Call", "Could not show ongoing call notification", e)
                container.callController.endCurrentCall()
                stopForegroundAndSelf()
            }
        }
        return START_NOT_STICKY
    }

    private fun startOngoingCall(call: CallPresentation) {
        val container = pimoteContainer
        val controller = container.callController
        val notifications = checkNotNull(getSystemService(NotificationManager::class.java))
        ensureChannel(notifications)
        val notification = buildNotification(call, callNotificationStatusText(controller.state.value), call.displayName)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        if (!call.fromCar) {
            runCatching { startActivity(inCallIntent()) }
                .onFailure { L.w("Call", "Could not open call screen", it) }
        }

        updates?.cancel()
        updates = scope.launch {
            combine(controller.state, controller.isHeld, container.sessionRepository.directory) { state, held, directory ->
                if (state is CallState.Idle || state is CallState.Ended || container.dialer.currentCall != call) {
                    return@combine null
                }
                val status = if (held) "On hold" else callNotificationStatusText(state)
                val name = if (call.fromCar) call.displayName else callDisplayName(state, directory) ?: call.displayName
                status to name
            }.distinctUntilChanged().takeWhile { it != null }.collect { render ->
                val (status, name) = checkNotNull(render)
                notifications.notify(NOTIFICATION_ID, buildNotification(call, status, name))
            }
            stopForegroundAndSelf()
        }
    }

    private fun inCallIntent() = Intent(this, InCallActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)

    private fun buildNotification(call: CallPresentation, statusText: String, displayName: String): Notification {
        val caller = Person.Builder().setName(displayName).setImportant(true).build()
        val contentIntent = PendingIntent.getActivity(this, 0, inCallIntent(), PendingIntent.FLAG_IMMUTABLE)
        val hangUpIntent = PendingIntent.getService(
            this,
            call.id.hashCode(),
            Intent(this, CallForegroundService::class.java).setAction(ACTION_HANGUP).putExtra(EXTRA_CALL_ID, call.id),
            PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(com.pimote.android.R.drawable.ic_call_end)
            .setContentTitle(displayName)
            .setContentText(statusText)
            .setContentIntent(contentIntent)
            .apply { if (!call.fromCar) setFullScreenIntent(contentIntent, true) }
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setStyle(NotificationCompat.CallStyle.forOngoingCall(caller, hangUpIntent))
            .build()
    }

    private fun stopForegroundAndSelf() {
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun ensureChannel(notifications: NotificationManager) {
        if (notifications.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(CHANNEL_ID, "Ongoing calls", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Shows the active Pimote voice call so you can hang up."
            setShowBadge(false)
            setSound(null, null)
        }
        notifications.createNotificationChannel(channel)
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        pimoteContainer.callController.onAppShutdown()
        stopForegroundAndSelf()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL_ID = "pimote_calls"
        private const val NOTIFICATION_ID = 0xCA11
        private const val ACTION_HANGUP = "com.pimote.android.call.action.HANGUP"
        private const val EXTRA_CALL_ID = "callId"

        fun start(context: Context) {
            context.startForegroundService(Intent(context, CallForegroundService::class.java))
        }
    }
}

fun callNotificationStatusText(state: CallState): String = when (state) {
    is CallState.Dialing -> "Calling…"
    is CallState.Binding, is CallState.Negotiating -> "Connecting…"
    is CallState.Active -> "Voice call"
    is CallState.Ended -> "Call ended"
    CallState.Idle -> "Voice call"
}
