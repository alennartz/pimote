package com.pimote.android.notifications.push

import android.app.Application
import com.pimote.android.net.WsTransport
import com.pimote.android.settings.Settings
import java.io.IOException
import kotlinx.coroutines.flow.flow
import okhttp3.OkHttpClient
import org.json.JSONObject
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class PushSubscriptionsTest {
    private val records get() = SavedRegistrations(RuntimeEnvironment.getApplication())
    private val distributor = FakeDistributor()
    private fun restart() = PushSubscriptions(records, distributor)

    @Test
    fun registrationOptsIntoSyncAndRecoveryOnlyReadsTheMatchingProfile() = runTest {
        val sent = mutableListOf<JSONObject>()
        val states = mutableListOf<String>()
        val transport = object : WsTransport {
            override fun open(url: String) = object : WsTransport.Connection {
                private var command: JSONObject? = null
                override val events = flow {
                    emit(WsTransport.Event.Open)
                    for (user in listOf("other", "me")) {
                        val frame = JSONObject().put("type", "notification_state").put("user", user)
                        emit(WsTransport.Event.TextMessage(frame.toString()))
                    }
                    val reply = JSONObject().put("id", command!!.getString("id")).put("success", true)
                    emit(WsTransport.Event.TextMessage(reply.toString()))
                }
                override fun send(text: String): Boolean {
                    command = JSONObject(text).also { sent.add(it) }
                    return true
                }
                override fun close(code: Int, reason: String?) = Unit
            }
        }
        val config = Settings.Config("https://example.org", user = "me")
        val server = PimotePushServer(config, OkHttpClient(), transport) { states.add(it.getString("user")) }
        server.register(distributor.subscription("instance"))
        server.recover()
        assertEquals(listOf("me", "me"), states)
        val registration = sent.single()
        assertEquals("register_push", registration.getString("type"))
        assertTrue(registration.getJSONObject("subscription").getBoolean("nativeSync"))
    }

    @Test
    fun twoServersSurviveRestartAndInterruptedKeyRotationIndependently() = runTest {
        val first = Server("key-A")
        val second = Server("key-B")
        restart().enable("A", first) { true }
        val old = distributor.instances.keys.single()
        restart().enable("B", second) { true }
        val other = (distributor.instances.keys - old).single()
        assertEquals("A", records.owner(old))
        assertTrue(records.read("A").nativeSync)
        assertEquals("B", records.owner(other))

        first.key = "new-key-A"
        first.loseResponse = true
        val failure = runCatching { restart().enable("A", first) { true } }.exceptionOrNull()
        assertTrue(failure is IOException)
        val replacement = (distributor.instances.keys - old - other).single()
        assertEquals("new-key-A", distributor.instances[replacement])
        assertEquals("A", records.owner(old))
        assertEquals("A", records.owner(replacement))
        assertEquals(2, first.registered.size)

        first.loseResponse = false
        restart().enable("A", first) { true }
        assertNull(records.owner(old))
        assertEquals("A", records.owner(replacement))
        assertEquals(mapOf(replacement to first.key, other to second.key), distributor.instances)
        assertEquals(setOf(distributor.subscription(replacement)), first.registered.values.toSet())
        restart().disable("A", first)
        assertNull(records.owner(replacement))
        assertTrue(first.registered.isEmpty())
        assertEquals("B", records.owner(other))
        assertEquals(setOf(distributor.subscription(other)), second.registered.values.toSet())
        assertEquals(mapOf(other to second.key), distributor.instances)
    }

    @Test
    fun endpointRefreshAndOfflineOptOutDoNotLeaveRoutableInstances() = runTest {
        val server = Server("key")
        restart().enable("id", server) { true }
        val instance = distributor.instances.keys.single()
        val original = server.registered.keys.single()

        distributor.version++
        restart().enable("id", server) { true }
        assertEquals(instance, distributor.instances.keys.single())
        assertNotEquals(original, server.registered.keys.single())
        assertEquals(distributor.subscription(instance), server.registered.values.single())
        assertFalse(server.hadDeliveryGap)

        server.offline = true
        assertTrue(runCatching { restart().disable("id", server) }.exceptionOrNull() is IOException)
        assertNull(records.owner(instance))
        assertTrue(distributor.instances.isEmpty())
        server.offline = false
        restart().disable("id", server)
        assertTrue(server.registered.isEmpty())
        assertTrue(records.serverIds.isEmpty())
    }

    private class FakeDistributor : Distributor {
        val instances = mutableMapOf<String, String>()
        var version = 1

        fun subscription(instance: String) = Subscription("https://push.test/$instance/$version", "key-$instance", "auth-$instance")

        override suspend fun subscribe(instance: String, vapidKey: String): Subscription {
            instances[instance] = vapidKey
            return subscription(instance)
        }

        override fun unsubscribe(instance: String) {
            instances.remove(instance)
        }
    }

    private class Server(var key: String) : PushServer {
        val registered = mutableMapOf<String, Subscription>()
        var loseResponse = false
        var offline = false
        var hadDeliveryGap = false

        override suspend fun vapidKey() = key
        override suspend fun register(subscription: Subscription) {
            registered[subscription.endpoint] = subscription
            if (loseResponse) throw IOException()
        }

        override suspend fun unregister(endpoint: String) {
            if (offline) throw IOException()
            registered.remove(endpoint)
            if (registered.isEmpty()) hadDeliveryGap = true
        }
    }
}
