package com.pimote.android.notifications

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import android.net.Uri
import com.pimote.android.app.MainActivity
import com.pimote.android.app.watchPreviews
import com.pimote.android.client.BuildConfig.HANDOFF_SCHEME
import com.pimote.android.settings.Settings
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class NotificationTrayTest {
    private val app get() = RuntimeEnvironment.getApplication()
    private val manager get() = checkNotNull(app.getSystemService(NotificationManager::class.java))
    private val shown get() = manager.activeNotifications.map { it.notification }
    private val Notification.title get() = extras.getCharSequence(Notification.EXTRA_TITLE).toString()
    private val Notification.phone get() = shadowOf(contentIntent).savedIntent
    private val Notification.watch get() = actions.single().actionIntent!!
    private val one = Settings.Config("https://one.example", id = "one", user = "alice", label = "Work", notifications = true)
    private val two = one.copy(id = "two", pimoteOrigin = "https://two.example", label = "Home")
    private val servers = listOf(one, two)
    private lateinit var tray: NotificationTray

    @Before fun start() {
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        tray = NotificationTray(app)
    }

    private fun push(id: Int, conversation: String, reason: String = "idle") = JSONObject()
        .put("user", "alice").put("notificationId", id).put("reason", reason).put("conversationId", conversation)
        .put("workspacePath", "/repo").put("workspaceName", "Project").put("conversationName", conversation)
        .put("interaction", JSONObject().put("title", "Question $id"))
        .put("download", JSONObject().put("filename", "report.pdf").put("sizeBytes", 15).put("downloadId", "f"))

    private fun state(version: Int, vararg pending: JSONObject) = JSONObject()
        .put("type", "notification_state").put("user", "alice").put("version", version)
        .put("pending", JSONArray(pending.toList()))

    private fun compact(version: Int, vararg ids: Int) = JSONObject()
        .put("version", version).put("ids", JSONArray(ids.toList()))

    @Test fun `only the viewed conversation is suppressed and its previous completion disappears`() {
        var viewed: String? = null
        tray = NotificationTray(app) { server, conversation -> server == one.id && conversation == viewed }
        tray.receive(one, push(1, "A"))
        viewed = "A"
        tray.receive(one, push(2, "A"))
        tray.receive(one, push(3, "A", "interaction"))
        tray.receive(one, push(4, "A", "download"))
        tray.receive(two, push(2, "A"))
        tray.receive(one, push(5, "B"))
        assertEquals(listOf("A", "B"), shown.map { it.title }.sorted())

        viewed = null
        tray.receive(one, push(1, "A"))
        tray.receive(one, push(3, "A", "interaction"))
        assertEquals(listOf("A", "B"), shown.map { it.title }.sorted())
        assertEquals("two", tray.consume(shown.single { it.title == "A" }.phone, servers)?.serverId)
    }

    @Test fun `silent snapshots and piggybacked state only remove through their version across restart`() {
        tray.receive(one, push(2, "A"))
        tray.receive(one, push(4, "B").put("state", compact(5, 4)))
        tray.receive(one, push(2, "A").put("state", compact(3, 2)))
        assertEquals("B", shown.single().title)
        tray.receive(one, push(10, "C"))
        tray.receive(one, JSONObject().put("type", "notification_sync").put("user", one.user)
            .put("state", compact(8, 6)))
        tray = NotificationTray(app)
        tray.reconcile(one, state(7, push(4, "B")))
        tray.receive(one, push(4, "B"))
        tray.receive(one, push(6, "D"))
        assertEquals(listOf("C", "D"), shown.map { it.title }.sorted())
        tray.reconcile(one, compact(11).put("user", "bob"))
        tray.reconcile(one, compact(11, 12).put("user", one.user))
        assertEquals(2, shown.size)
        tray.reconcile(one, compact(11).put("user", one.user))
        assertTrue(shown.isEmpty())
    }

    @Test fun `late and expired pushes still invalidate stale cards without extending display deadlines`() {
        val now = System.currentTimeMillis()
        tray.receive(one, push(1, "A"))
        tray.receive(one, push(2, "B").put("sentAt", now - 601_000).put("state", compact(3, 2)))
        tray.receive(one, push(4, "C", "download").put("sentAt", now - 601_000))
        tray.receive(one, push(5, "D", "interaction").put("sentAt", now - 1_801_000))
        tray.receive(one, push(6, "E").put("expiresAt", now))
        assertTrue(shown.isEmpty())

        tray.receive(one, push(7, "F", "interaction").put("sentAt", now - 1_200_000))
        tray.receive(one, push(8, "G").put("sentAt", now).put("expiresAt", now + 60_000))
        tray.receive(one, push(9, "H", "download").put("sentAt", now).put("expiresAt", now + 86_400_000))
        tray = NotificationTray(app)
        tray.routeToWatch(one.id)
        assertTrue(shown.single { it.title == "F" }.timeoutAfter in 41_000_000..42_000_000)
        assertTrue(shown.single { it.title == "G" }.timeoutAfter in 1..60_000)
        assertTrue(shown.single { it.title == "H" }.timeoutAfter in 7_000_000..7_200_000)
        val previews = JSONArray(watchPreviews(one, tray.watchCards.value))
        assertEquals(2, previews.length())
        assertEquals(now + 60_000, previews.getJSONObject(0).getLong("expiresAt"))
        assertEquals(now - 1_200_000, previews.getJSONObject(1).getLong("sentAt"))
    }

    @Test fun `a system timeout or swipe without a callback cannot be undone by routing or regrouping`() {
        tray.receive(one, push(1, "A"))
        val old = shown.single().phone
        manager.cancelAll()
        tray.routeToWatch(one.id)
        assertTrue(tray.watchCards.value.isEmpty())
        assertNull(tray.consume(old, servers))
        tray.receive(one, push(2, "B"))
        tray.receive(one, push(3, "C"))
        tray.reconcile(one, compact(4, 1, 2, 3).put("user", one.user))
        tray.receive(one, push(1, "A"))
        assertEquals(listOf("B", "C"), shown.map { it.title }.sorted())
    }

    @Test fun `a summary spans one server and workspace and opens only its newest completion after restart`() {
        tray.receive(one, push(5, "A"))
        tray.receive(one, push(2, "B"))
        tray.receive(two, push(5, "A"))
        tray.receive(one, push(4, "C"))
        tray.receive(one, push(6, "D").put("workspacePath", "/other"))
        assertEquals(3, shown.size)
        val summary = shown.single { it.title.contains("3 conversations updated") }
        assertTrue(summary.contentIntent.isImmutable)
        assertEquals(MainActivity::class.java.name, summary.phone.component?.className)
        tray = NotificationTray(app)
        assertNull(tray.consume(summary.phone, listOf(two)))
        val route = requireNotNull(tray.consume(summary.phone, servers))
        assertEquals("one", route.serverId)
        assertEquals("one.example", route.url.host)
        assertEquals(one.user, route.url.getQueryParameter("notificationUser"))
        assertEquals("A", route.url.getQueryParameter("conversationId"))
        assertEquals("/repo", route.url.getQueryParameter("workspacePath"))
        assertNull(tray.consume(summary.phone, servers))
        assertEquals(listOf("A", "B", "C", "D"), shown.map { it.title }.sorted())
        tray.clear(one.id)
        assertEquals("two", tray.consume(shown.single().phone, servers)?.serverId)
    }

    @Test fun `an older completion cannot cause fresh workspace alerts to disappear early`() {
        val now = System.currentTimeMillis()
        tray.receive(one, push(1, "A").put("expiresAt", now + 60_000))
        tray.receive(one, push(2, "B"))
        tray.receive(one, push(3, "C"))
        assertEquals(3, shown.size)
        tray.receive(one, push(4, "D"))
        assertEquals(2, shown.size)
        assertTrue(shown.single { it.title == "A" }.timeoutAfter <= 60_000)
        assertTrue(shown.single { "3 conversations updated" in it.title }.timeoutAfter > 7_000_000)
    }

    @Test fun `a known replacement stays silent but a fresh completion after more work can alert`() {
        tray.receive(one, push(1, "A"))
        val fresh = shown.single().groupAlertBehavior
        tray.reconcile(one, state(4, push(3, "A")))
        tray = NotificationTray(app)
        tray.receive(one, push(3, "A"))
        assertNotEquals(fresh, shown.single().groupAlertBehavior)
        tray.reconcile(one, state(5))
        tray.receive(one, push(6, "A"))
        assertEquals(fresh, shown.single().groupAlertBehavior)
    }

    @Test fun `a snapshot can precede its replacement push but never clears a later push or recreates a swipe`() {
        val pending = push(7, "A")
        tray.receive(one, push(3, "A"))
        val old = shown.single()
        tray.reconcile(one, state(8, pending))
        assertTrue(shown.isEmpty())
        tray = NotificationTray(app)
        tray.receive(one, pending)
        tray.dismiss(shadowOf(old.deleteIntent).savedIntent)
        assertNull(tray.consume(old.phone, servers))
        tray.receive(one, push(15, "B"))
        tray.reconcile(one, state(10))
        tray.reconcile(one, state(9, pending))
        tray = NotificationTray(app)
        tray.receive(one, pending)
        val survivor = shown.single()
        assertEquals("B", survivor.title)
        tray.dismiss(shadowOf(survivor.deleteIntent).savedIntent)
        tray = NotificationTray(app)
        tray.reconcile(one, state(17, push(15, "B")))
        tray.receive(one, push(15, "B"))
        assertTrue(shown.isEmpty())
    }

    @Test fun `questions have separate watch destinations and downloads only open the conversation inbox`() {
        tray.routeToWatch(one.id)
        val question = push(2, "B+?&", "interaction")
        tray.receive(one, push(1, "A", "interaction"))
        tray.receive(one, question)
        tray.receive(one, push(3, "File", "download"))
        val second = shown.single { it.title == "B+?&" }
        assertTrue(second.flags and Notification.FLAG_LOCAL_ONLY != 0)
        assertTrue(second.watch.isImmutable)
        assertNotEquals(shown.single { it.title == "A" }.watch, second.watch)
        val open = shadowOf(second.watch).savedIntent
        assertEquals(OpenOnWatchActivity::class.java.name, open.component?.className)
        assertNull(tray.watchTarget(open, listOf(two)))
        val view = requireNotNull(tray.watchTarget(open, listOf(two, one)))
        assertEquals(Intent.ACTION_VIEW, view.action)
        assertTrue(view.hasCategory(Intent.CATEGORY_BROWSABLE))
        val uri = requireNotNull(view.data)
        assertEquals(HANDOFF_SCHEME, uri.scheme)
        assertEquals("conversation", uri.authority)
        assertEquals(setOf("account", "kind", "conversationId", "notificationId"), uri.queryParameterNames)
        assertEquals("e9a13aaaf59239775afaaac146b888493377ef14f01b65b29a3f67842e4794bb", uri.getQueryParameter("account"))
        assertEquals("B+?&", uri.getQueryParameter("conversationId"))
        assertEquals("interaction", uri.getQueryParameter("kind"))
        assertEquals("2", uri.getQueryParameter("notificationId"))
        val file = shown.single { it.title == "File" }
        assertTrue(file.actions.isNullOrEmpty())
        val route = requireNotNull(tray.consume(file.phone, servers))
        assertEquals("true", route.url.getQueryParameter("openDownloads"))
        assertEquals("File", route.url.getQueryParameter("conversationId"))
        tray.reconcile(one, state(4, question))
        assertEquals(second.contentIntent, shown.single().contentIntent)
        tray.reconcile(one, state(5))
        assertNull(tray.watchTarget(open, listOf(one)))
        assertTrue(shown.isEmpty())
    }

    @Test fun `watch readiness reroutes only the selected profile and receipts cannot dismiss replacements`() {
        tray.receive(one, push(1, "First"))
        tray.receive(two, push(2, "Second"))
        assertTrue(shown.all { it.actions.isNullOrEmpty() })
        tray.routeToWatch(one.id)
        val original = tray.watchCards.value.single().latest.token
        assertTrue(shown.single { it.title == "Second" }.actions.isNullOrEmpty())
        tray.receive(one, push(3, "First"))
        tray.openedOnWatch(original)
        val replacement = tray.watchCards.value.single().latest.token
        assertNotEquals(original, replacement)
        tray = NotificationTray(app)
        tray.openedOnWatch(replacement)
        assertEquals("Second", shown.single().title)
        tray.routeToWatch(two.id)
        val token = tray.watchCards.value.single().latest.token
        val scheme = if (app.packageName.endsWith(".debug")) "pimote-android-debug" else "pimote-android"
        val transfer = Intent(Intent.ACTION_VIEW, Uri.parse("$scheme://phone/$token")).addCategory(Intent.CATEGORY_BROWSABLE)
        assertEquals(MainActivity::class.java.name, transfer.resolveActivity(app.packageManager)?.className)
        assertNull(tray.consume(Intent(transfer).setData(Uri.parse("$HANDOFF_SCHEME://phone/$token?conversation=bad")), servers))
        assertEquals("Second", tray.consume(transfer, servers)?.url?.getQueryParameter("conversationId"))
        assertNull(tray.consume(transfer, servers))
        assertTrue(tray.watchCards.value.isEmpty())
    }

    @Test fun `only current alerts can open their saved origin and encoded destination`() {
        tray.receive(one, push(1, "A").put("user", "other"))
        tray.receive(one.copy(notifications = false), push(1, "A"))
        assertTrue(shown.isEmpty())
        val conversation = "B+?&openDownloads=true"
        tray.receive(one, push(2, conversation))
        val phone = shown.single().phone
        assertNull(tray.consume(Intent(phone).setData(Uri.parse("pimote-alert:forged")), servers))
        tray.receive(one, push(3, conversation).put("workspacePath", "/new & updated"))
        tray.receive(one, push(2, conversation))
        assertNull(tray.consume(phone, servers))
        val forged = Intent(shown.single().phone).putExtra("serverId", two.id)
        val url = requireNotNull(tray.consume(forged, servers)).url
        assertEquals("one.example", url.host)
        assertEquals(conversation, url.getQueryParameter("conversationId"))
        assertEquals("/new & updated", url.getQueryParameter("workspacePath"))
        assertNull(url.getQueryParameter("openDownloads"))
    }
}
