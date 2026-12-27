package com.pimote.wear

import android.Manifest
import android.app.Application
import android.app.NotificationManager
import android.net.Uri
import com.pimote.android.client.BuildConfig.HANDOFF_SCHEME
import com.pimote.android.auth.ManagedOAuth.Credentials
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class WatchAlertsTest {
    private val account = "8da2cd218d5d476aa571554c09b1223526b49de8965b658110800c984d563cfa"
    private fun uri(id: Int) = "$HANDOFF_SCHEME://session?account=$account&sessionId=peer%2Fsession&kind=interaction&notificationId=$id"
    private val selected = PhoneSelection("work", "https://example.org", "alex", "direct")
    private fun state(vararg ids: Int) = PhoneState(selected, notifications = true, previews = JSONArray(ids.map {
        JSONObject().put("token", "ref-$it").put("uri", uri(it)).put("title", "Question").put("body", "Choose")
    }).toString())

    @Test fun liveQueueClearsOnlyOpenedOrResolvedAlertsForThisAccount() {
        val app = RuntimeEnvironment.getApplication()
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val receipts = mutableSetOf<String>()
        val tray = WatchAlerts(app) { receipts.add(it) }
        tray.sync(state(22, 24, 25))
        tray.reconcile(Credentials("other.example.org", "alex", null), 26, emptySet())
        assertTrue(receipts.isEmpty())
        tray.reconcile(Credentials("example.org", "alex", null), 24, setOf(24))
        assertEquals(setOf("ref-22"), receipts)
        tray.opened(requireNotNull(SessionAlert.parse(Uri.parse(uri(24)))))
        assertEquals(setOf("ref-22", "ref-24"), receipts)
        tray.sync(state(22, 24, 25))
        assertEquals("ref-25", app.getSystemService(NotificationManager::class.java).activeNotifications.single().tag)
    }

    @Test fun localContentOpensExactSessionAndPhoneActionCarriesOnlyAnOpaqueReference() {
        val app = RuntimeEnvironment.getApplication()
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val manager = app.getSystemService(NotificationManager::class.java)
        val tray = WatchAlerts(app)
        tray.sync(state(24))
        val card = manager.activeNotifications.single().notification
        val open = shadowOf(card.contentIntent).savedIntent
        assertEquals(MainActivity::class.java.name, open.component?.className)
        assertEquals(Uri.parse(uri(24)), open.data)
        val watch = card.actions.single { it.title == "Open on watch" }
        assertEquals(card.contentIntent, watch.actionIntent)
        val phone = card.actions.single { it.title == "Open on phone" }
        val transfer = shadowOf(phone.actionIntent).savedIntent
        assertEquals(OpenOnPhoneActivity::class.java.name, transfer.component?.className)
        assertEquals("$HANDOFF_SCHEME://phone/ref-24", transfer.dataString)
        manager.cancelAll()
        WatchAlerts(app).sync(state(24, 25))
        assertEquals("ref-25", manager.activeNotifications.single().tag)
        tray.sync(state(25).copy(selection = selected.copy(profile = "other")))
        assertTrue(manager.activeNotifications.isEmpty())
        tray.sync(state(24).copy(notifications = false))
        assertTrue(manager.activeNotifications.isEmpty())
    }
}
