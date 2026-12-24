package com.pimote.android.notifications

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import android.net.Uri
import com.pimote.android.app.MainActivity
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

    private fun push(id: Int, session: String, reason: String = "idle") = JSONObject()
        .put("user", "alice").put("notificationId", id).put("reason", reason).put("sessionId", session)
        .put("workspacePath", "/repo").put("workspaceName", "Project").put("sessionName", session)
        .put("interaction", JSONObject().put("title", "Question $id"))
        .put("download", JSONObject().put("filename", "report.pdf").put("sizeBytes", 15).put("downloadId", "f"))

    private fun state(version: Int, vararg pending: JSONObject) = JSONObject()
        .put("type", "notification_state").put("user", "alice").put("version", version)
        .put("pending", JSONArray(pending.toList()))

    @Test fun `while the trusted browser is visible no native push posts or replays later`() {
        var browserVisible = false
        tray = NotificationTray(app) { browserVisible }
        tray.receive(one, push(1, "Existing"))
        browserVisible = true
        tray.receive(one, push(2, "Completion"))
        tray.receive(two, push(3, "Question", "interaction"))
        tray.receive(two, push(4, "File", "download"))
        assertEquals(listOf("Existing"), shown.map { it.title })

        browserVisible = false
        tray.receive(two, push(3, "Question", "interaction"))
        tray.receive(two, push(5, "New"))
        assertEquals(listOf("Existing", "New"), shown.map { it.title }.sorted())
    }

    @Test fun `a summary spans one server and workspace and opens only its newest completion after restart`() {
        tray.receive(one, push(5, "A"))
        tray.receive(one, push(2, "B"))
        tray.receive(two, push(5, "A"))
        tray.receive(one, push(4, "C"))
        tray.receive(one, push(6, "D").put("workspacePath", "/other"))
        assertEquals(3, shown.size)
        val summary = shown.single { it.title.contains("3 sessions updated") }
        assertTrue(summary.contentIntent.isImmutable)
        assertEquals(MainActivity::class.java.name, summary.phone.component?.className)
        tray = NotificationTray(app)
        assertNull(tray.consume(summary.phone, listOf(two)))
        val route = requireNotNull(tray.consume(summary.phone, servers))
        assertEquals("one", route.serverId)
        assertEquals("one.example", route.url.host)
        assertEquals("A", route.url.getQueryParameter("sessionId"))
        assertEquals("/repo", route.url.getQueryParameter("workspacePath"))
        assertNull(tray.consume(summary.phone, servers))
        assertEquals(listOf("A", "B", "C", "D"), shown.map { it.title }.sorted())
        tray.clear(one.id)
        assertEquals("two", tray.consume(shown.single().phone, servers)?.serverId)
    }

    @Test fun `a snapshot can precede its replacement push but never clears a later push or recreates a swipe`() {
        val pending = push(7, "A")
        tray.receive(one, push(3, "A"))
        val old = shown.single()
        tray.reconcile(one, state(8, pending))
        assertEquals(old.contentIntent, shown.single().contentIntent)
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

    @Test fun `questions have separate watch destinations and downloads only open the session inbox`() {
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
        assertEquals("session", uri.authority)
        assertEquals(setOf("account", "kind", "sessionId", "notificationId"), uri.queryParameterNames)
        assertEquals("e9a13aaaf59239775afaaac146b888493377ef14f01b65b29a3f67842e4794bb", uri.getQueryParameter("account"))
        assertEquals("B+?&", uri.getQueryParameter("sessionId"))
        assertEquals("interaction", uri.getQueryParameter("kind"))
        assertEquals("2", uri.getQueryParameter("notificationId"))
        val file = shown.single { it.title == "File" }
        assertTrue(file.actions.isNullOrEmpty())
        val route = requireNotNull(tray.consume(file.phone, servers))
        assertEquals("true", route.url.getQueryParameter("openDownloads"))
        assertEquals("File", route.url.getQueryParameter("sessionId"))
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
        assertNull(tray.consume(Intent(transfer).setData(Uri.parse("$HANDOFF_SCHEME://phone/$token?session=bad")), servers))
        assertEquals("Second", tray.consume(transfer, servers)?.url?.getQueryParameter("sessionId"))
        assertNull(tray.consume(transfer, servers))
        assertTrue(tray.watchCards.value.isEmpty())
    }

    @Test fun `only current alerts can open their saved origin and encoded destination`() {
        tray.receive(one, push(1, "A").put("user", "other"))
        tray.receive(one.copy(notifications = false), push(1, "A"))
        assertTrue(shown.isEmpty())
        val session = "B+?&openDownloads=true"
        tray.receive(one, push(2, session))
        val phone = shown.single().phone
        assertNull(tray.consume(Intent(phone).setData(Uri.parse("pimote-alert:forged")), servers))
        tray.receive(one, push(3, session).put("workspacePath", "/new & updated"))
        tray.receive(one, push(2, session))
        assertNull(tray.consume(phone, servers))
        val forged = Intent(shown.single().phone).putExtra("serverId", two.id)
        val url = requireNotNull(tray.consume(forged, servers)).url
        assertEquals("one.example", url.host)
        assertEquals(session, url.getQueryParameter("sessionId"))
        assertEquals("/new & updated", url.getQueryParameter("workspacePath"))
        assertNull(url.getQueryParameter("openDownloads"))
    }
}
