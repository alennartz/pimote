package com.pimote.wear

import android.Manifest
import android.app.Application
import android.app.Notification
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
    private fun uri(id: Number, kind: String = "interaction") =
        "$HANDOFF_SCHEME://conversation?account=$account&conversationId=peer%2Fconversation&kind=$kind&notificationId=$id"
    private val selected = PhoneSelection("work", "https://example.org", "alex", "direct")
    private fun state(
        vararg ids: Int, sentAt: Long = System.currentTimeMillis(), expiresAt: Long = sentAt + 60_000,
    ) = PhoneState(selected, notifications = true, previews = JSONArray(ids.map {
        JSONObject().put("token", "ref-$it").put("uri", uri(it)).put("title", "Question").put("body", "Choose")
            .put("sentAt", sentAt).put("expiresAt", expiresAt)
    }).toString())

    @Test fun aSummaryCanLoseMembersWithoutChangingItsOpenTargetOrRevivingASwipe() {
        val app = RuntimeEnvironment.getApplication()
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val manager = app.getSystemService(NotificationManager::class.java)
        val tray = WatchAlerts(app)
        val snapshot = state(24)
        fun summary(names: String): PhoneState {
            val cards = JSONArray(snapshot.previews)
            cards.getJSONObject(0).put("summary", true).put("uri", uri(24, "idle")).put("body", names)
            return snapshot.copy(previews = cards.toString())
        }
        tray.sync(summary("A, B, C, D"))
        tray.sync(summary("A, B, D"))
        val current = manager.activeNotifications.single().notification
        assertEquals("A, B, D", current.extras.getCharSequence(Notification.EXTRA_TEXT))
        manager.cancelAll()
        tray.sync(summary("A, B, E"))
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun ungroupingRestoresTheRemainingAlertsUnlessTheSummaryWasSwiped() {
        val app = RuntimeEnvironment.getApplication()
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val manager = app.getSystemService(NotificationManager::class.java)
        val tray = WatchAlerts(app)
        val snapshot = state(24)
        val cards = JSONArray(snapshot.previews)
        cards.getJSONObject(0).put("summary", true).put("uri", uri(24, "idle"))
            .put("members", JSONArray(listOf("ref-22", "ref-23", "ref-24")))
        val group = snapshot.copy(previews = cards.toString())
        tray.sync(group)
        tray.sync(state(22, 23))
        assertEquals(2, manager.activeNotifications.size)
        tray.sync(group)
        assertEquals("ref-24", manager.activeNotifications.single().tag)
        manager.cancelAll()
        WatchAlerts(app).sync(state(22, 23))
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test fun resolvingTheSummaryTargetDoesNotDismissItsOtherMembers() {
        val app = RuntimeEnvironment.getApplication()
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val manager = app.getSystemService(NotificationManager::class.java)
        val tray = WatchAlerts(app) {}
        val snapshot = state(24)
        val cards = JSONArray(snapshot.previews)
        cards.getJSONObject(0).put("summary", true).put("uri", uri(24, "idle"))
            .put("members", JSONArray(listOf("ref-22", "ref-23", "ref-24")))
        val group = snapshot.copy(previews = cards.toString())
        tray.sync(group)
        tray.reconcile(Credentials("example.org", "alex", null), 25, setOf(22, 23))
        tray.sync(group)
        assertTrue(manager.activeNotifications.isEmpty())
        WatchAlerts(app).sync(state(22, 23))
        assertEquals(setOf("ref-22", "ref-23"), manager.activeNotifications.map { it.tag }.toSet())
    }

    @Test fun queueResolutionCanBeatAPhonePreview() {
        val app = RuntimeEnvironment.getApplication()
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val manager = app.getSystemService(NotificationManager::class.java)
        val credentials = Credentials("example.org", "alex", null)
        WatchAlerts(app).reconcile(credentials, 24, setOf(23))
        val tray = WatchAlerts(app)
        tray.reconcile(credentials, 22, setOf(22))
        tray.sync(state(22, 23, 25))
        assertEquals(setOf("ref-23", "ref-25"), manager.activeNotifications.map { it.tag }.toSet())
    }

    @Test fun reconnectOnlyDeliversNewAlertsInsideTheirDeliveryWindow() {
        val app = RuntimeEnvironment.getApplication()
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val manager = app.getSystemService(NotificationManager::class.java)
        val now = System.currentTimeMillis()
        val tray = WatchAlerts(app)
        tray.sync(state(24))
        tray.sync(state(24, 25, sentAt = now - 31 * 60_000, expiresAt = now + 60_000))
        assertEquals("ref-24", manager.activeNotifications.single().tag)
        val legacy = state(26, 27)
        val previews = JSONArray(legacy.previews)
        for (i in 0..1) {
            val card = previews.getJSONObject(i)
            card.remove("sentAt")
            card.remove("expiresAt")
            card.put("uri", uri(now - i * 900_000, "idle"))
        }
        tray.sync(legacy.copy(previews = previews.toString()))
        assertEquals("ref-26", manager.activeNotifications.single().tag)
    }

    @Test fun delayedPhonePreviewsCannotExtendOrReviveExpiredAlerts() {
        val app = RuntimeEnvironment.getApplication()
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val manager = app.getSystemService(NotificationManager::class.java)
        val tray = WatchAlerts(app)
        tray.sync(state(24))
        assertTrue(manager.activeNotifications.single().notification.timeoutAfter in 1..60_000)
        WatchAlerts(app).sync(state(24, 25, expiresAt = System.currentTimeMillis() - 1))
        assertTrue(manager.activeNotifications.isEmpty())
    }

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
        tray.opened(requireNotNull(ConversationAlert.parse(Uri.parse(uri(24)))))
        assertEquals(setOf("ref-22", "ref-24"), receipts)
        tray.sync(state(22, 24, 25))
        assertEquals("ref-25", app.getSystemService(NotificationManager::class.java).activeNotifications.single().tag)
    }

    @Test fun localContentOpensExactConversationAndPhoneActionCarriesOnlyAnOpaqueReference() {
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
