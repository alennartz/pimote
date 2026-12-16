package com.pimote.android.notifications.push

import android.content.Context
import com.pimote.android.app.pimoteContainer
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

class PimotePushService : PushService() {
    private val push get() = pimoteContainer.nativePush

    override fun onMessage(message: PushMessage, instance: String) {
        if (message.decrypted) push.receive(instance, message.content)
    }

    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val keys = endpoint.pubKeySet
        val subscription = if (keys != null && endpoint.url.startsWith("https://fcm.googleapis.com/fcm/send/")) {
            Subscription(endpoint.url, keys.pubKey, keys.auth)
        } else null
        push.distributor.complete(instance, subscription)
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        push.distributor.complete(instance, null)
    }

    override fun onTempUnavailable(instance: String) {
        push.distributor.complete(instance, null)
    }

    override fun onUnregistered(instance: String) {
        push.distributor.complete(instance, null)
    }
}

/** UnifiedPush owns each instance's encryption keys and deletes them on unregister. */
internal class FcmDistributor(
    private val context: Context,
    private val changed: (String, String?) -> Unit,
) : Distributor {
    private val waiting = ConcurrentHashMap<String, CompletableDeferred<Subscription>>()

    override suspend fun subscribe(instance: String, vapidKey: String): Subscription {
        val reply = CompletableDeferred<Subscription>()
        check(waiting.putIfAbsent(instance, reply) == null)
        try {
            synchronized(this) {
                if (context.packageName !in UnifiedPush.getDistributors(context)) {
                    throw PushFailure("Alerts need Google Play services")
                }
                UnifiedPush.saveDistributor(context, context.packageName)
                UnifiedPush.register(context, instance = instance, vapid = vapidKey)
            }
            return withTimeoutOrNull(30_000) { reply.await() }
                ?: throw PushFailure("Google Play services timed out")
        } finally {
            waiting.remove(instance, reply)
        }
    }

    override fun unsubscribe(instance: String) {
        synchronized(this) { UnifiedPush.unregister(context, instance) }
    }

    fun complete(instance: String, subscription: Subscription?) {
        val reply = waiting[instance]
        when {
            reply == null -> changed(instance, subscription?.endpoint)
            subscription == null -> reply.completeExceptionally(PushFailure("Could not register with Google Play services"))
            else -> reply.complete(subscription)
        }
    }
}
