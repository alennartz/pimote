package com.pimote.android.notifications.push

import java.util.UUID

internal data class Subscription(val endpoint: String, val p256dh: String, val auth: String)

internal interface PushServer {
    suspend fun vapidKey(): String
    suspend fun register(subscription: Subscription)
    suspend fun unregister(endpoint: String)
}

internal interface Distributor {
    suspend fun subscribe(instance: String, vapidKey: String): Subscription
    fun unsubscribe(instance: String)
}

internal data class Registration(
    val instances: Map<String, String> = emptyMap(), // opaque instance -> VAPID public key
    val endpoints: Set<String> = emptySet(),
    val activeEndpoint: String? = null,
    val nativeSync: Boolean = false,
)

internal interface Registrations {
    fun read(serverId: String): Registration
    fun save(serverId: String, registration: Registration)
}

/** One writer per server. Persist intent before either remote call: a lost response
 * doesn't mean the server didn't install the subscription. */
internal class PushSubscriptions(
    private val records: Registrations,
    private val distributor: Distributor,
) {
    suspend fun enable(serverId: String, server: PushServer, stillEnabled: () -> Boolean) {
        val key = server.vapidKey()
        if (!stillEnabled()) return
        val previous = records.read(serverId)
        val instance = previous.instances.entries.firstOrNull { it.value == key }?.key
            ?: UUID.randomUUID().toString()
        val pending = previous.copy(instances = previous.instances + (instance to key))
        records.save(serverId, pending)
        val subscription = distributor.subscribe(instance, key)
        if (!stillEnabled()) return
        val attempted = pending.copy(endpoints = pending.endpoints + subscription.endpoint)
        records.save(serverId, attempted)
        server.register(subscription)

        // Keep the working registration until the replacement is acknowledged.
        (attempted.instances.keys - instance).forEach(distributor::unsubscribe)
        val active = attempted.copy(
            instances = mapOf(instance to key),
            activeEndpoint = subscription.endpoint,
            nativeSync = true,
        )
        records.save(serverId, active)
        retireEndpoints(serverId, server, active)
    }

    suspend fun disable(serverId: String, server: PushServer?) {
        val previous = records.read(serverId)
        previous.instances.keys.forEach(distributor::unsubscribe)
        val disabled = Registration(endpoints = previous.endpoints)
        records.save(serverId, disabled)
        if (server != null) retireEndpoints(serverId, server, disabled)
    }

    private suspend fun retireEndpoints(serverId: String, server: PushServer, record: Registration) {
        var remaining = record
        for (url in record.endpoints) {
            if (url == record.activeEndpoint) continue
            server.unregister(url)
            remaining = remaining.copy(endpoints = remaining.endpoints - url)
            records.save(serverId, remaining)
        }
    }
}
