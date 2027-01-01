package com.pimote.android.app

import android.Manifest
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Binder
import android.os.Looper
import android.support.customtabs.ICustomTabsCallback
import android.support.customtabs.ICustomTabsService
import androidx.activity.ComponentActivity
import androidx.browser.customtabs.CustomTabsCallback
import androidx.browser.customtabs.CustomTabsService
import androidx.browser.customtabs.TrustedWebUtils
import androidx.lifecycle.lifecycleScope
import androidx.work.Configuration
import androidx.work.WorkManager
import com.pimote.android.client.BuildConfig.HANDOFF_SCHEME
import com.pimote.android.settings.Settings
import io.mockk.every
import io.mockk.mockk
import io.mockk.verify
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = PimoteApp::class, sdk = [35])
class TrustedBrowserTest {
    private val app get() = RuntimeEnvironment.getApplication()
    private val service = mockk<ICustomTabsService>()
    private val origin = Uri.parse("https://pimote.example")

    @Before
    fun connectBrowser() {
        val browser = ComponentName("com.android.chrome", "BrowserService")
        val packages = shadowOf(app.packageManager)
        packages.addServiceIfNotPresent(browser)
        packages.addIntentFilterForService(browser, IntentFilter(CustomTabsService.ACTION_CUSTOM_TABS_CONNECTION).apply {
            addCategory(CustomTabsService.TRUSTED_WEB_ACTIVITY_CATEGORY)
        })
        val binder = Binder().apply { attachInterface(service, ICustomTabsService.DESCRIPTOR) }
        every { service.asBinder() } returns binder
        every { service.warmup(any()) } returns true
        every { service.newSession(any()) } returns true
        every { service.validateRelationship(any(), any(), any(), any()) } returns true
        shadowOf(app).setComponentNameAndServiceForBindService(browser, binder)
    }

    @Test
    fun `a conversation opens as a trusted web activity without waiting for a relationship callback`() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        val url = Uri.parse("$origin/?conversationId=abc&workspacePath=example")
        activity.lifecycleScope.async { activity.openTrustedWebActivity(url) }
        shadowOf(Looper.getMainLooper()).idle()

        val launch = shadowOf(app).nextStartedActivity
        assertEquals(url, launch.data)
        assertTrue(launch.getBooleanExtra(TrustedWebUtils.EXTRA_LAUNCH_AS_TRUSTED_WEB_ACTIVITY, false))
        verify(exactly = 0) { service.validateRelationship(any(), any(), any(), any()) }
    }

    @Test
    fun `only the verified page pairs an action with its tap and receives phone state after returning`() {
        if (!WorkManager.isInitialized()) WorkManager.initialize(app, Configuration.Builder().build())
        val config = runBlocking { app.pimoteContainer.settings.save(Settings.Config(origin.toString(), user = "work")) }
        val messages = mutableListOf<JSONObject>()
        lateinit var callback: ICustomTabsCallback
        every { service.newSession(any()) } answers { callback = firstArg(); true }
        every { service.requestPostMessageChannelWithExtras(any(), origin, any()) } returns true
        every { service.postMessage(any(), any(), any()) } answers {
            messages.add(JSONObject(secondArg<String>()))
            CustomTabsService.RESULT_SUCCESS
        }
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        val main = shadowOf(Looper.getMainLooper())
        activity.lifecycleScope.async { activity.openTrustedWebActivity(Uri.parse("$origin/conversations/test"), server = config) }
        main.idle()
        assertEquals("$origin/conversations/test?pimoteAndroid=1", shadowOf(app).nextStartedActivity.dataString)
        callback.onNavigationEvent(CustomTabsCallback.TAB_SHOWN, null)
        callback.onNavigationEvent(CustomTabsCallback.NAVIGATION_FINISHED, null)
        callback.onRelationshipValidationResult(CustomTabsService.RELATION_USE_AS_ORIGIN, Uri.parse("https://other.example"), true, null)
        main.idle()
        verify(exactly = 0) { service.requestPostMessageChannelWithExtras(any(), any(), any()) }
        callback.onRelationshipValidationResult(CustomTabsService.RELATION_USE_AS_ORIGIN, origin, true, null)
        main.idle()
        callback.onRelationshipValidationResult(CustomTabsService.RELATION_USE_AS_ORIGIN, origin, true, null)
        main.idle()
        verify(exactly = 1) { service.requestPostMessageChannelWithExtras(any(), origin, any()) }
        callback.onMessageChannelReady(null)
        main.idle()
        val key = messages.single().getString("channel")
        fun send(action: String, id: String, channel: String = key) {
            callback.onPostMessage(JSONObject().put("action", action).put("channel", channel)
                .put("request", id).put("data", JSONObject()).toString(), null)
            main.idle()
        }
        send("ready", "")
        assertEquals("work", messages.last().getJSONObject("settings").getString("user"))
        assertEquals("idle", messages.last().getJSONObject("call").getString("phase"))
        val id = UUID.randomUUID().toString()
        val tap = Intent(Intent.ACTION_VIEW, Uri.parse("$HANDOFF_SCHEME://bridge/$id"))
        val actions = app.pimoteContainer.phoneActions
        val waiting = activity.lifecycleScope.async { actions.take(tap) }
        send("settings.browser", id, "stale")
        assertTrue(waiting.isActive)
        send("settings.browser", id)
        assertTrue(waiting.isCompleted)
        runBlocking { checkNotNull(waiting.await()).invoke(activity) }
        assertEquals(config.pimoteOrigin, shadowOf(app).nextStartedActivity.dataString)
        val replay = activity.lifecycleScope.async { actions.take(tap) }
        main.idle()
        assertTrue(replay.isActive)
        replay.cancel()
        callback.onNavigationEvent(CustomTabsCallback.TAB_HIDDEN, null)
        main.idle()
        val count = messages.size
        runBlocking { app.pimoteContainer.settings.setNotifications(config.id, true) }
        main.idle()
        assertEquals(count, messages.size)
        callback.onNavigationEvent(CustomTabsCallback.TAB_SHOWN, null)
        main.idle()
        assertTrue(messages.last().getJSONObject("settings").getBoolean("notifications"))
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val manager = checkNotNull(app.getSystemService(NotificationManager::class.java))
        fun alert(id: Int, conversation: String) {
            app.pimoteContainer.tray.receive(config.copy(notifications = true), JSONObject()
                .put("user", "work").put("reason", "idle").put("notificationId", id)
                .put("conversationId", conversation).put("workspacePath", "/example"))
        }
        fun sync(user: String) {
            val data = JSONObject().put("user", user).put("ids", JSONArray())
                .put("version", 2).put("viewedConversationId", "active")
            callback.onPostMessage(JSONObject().put("channel", key).put("action", "notifications")
                .put("data", data).toString(), null)
            main.idle()
        }
        alert(1, "old")
        sync("other")
        assertEquals(1, manager.activeNotifications.size)
        sync("work")
        assertEquals(0, manager.activeNotifications.size)
        alert(3, "active")
        alert(4, "another")
        assertEquals(1, manager.activeNotifications.size)
        callback.onNavigationEvent(CustomTabsCallback.TAB_HIDDEN, null)
        main.idle()
        alert(5, "active")
        assertEquals(2, manager.activeNotifications.size)
        main.idle()
    }

    @Test
    fun `shared files stay on the phone while the browser has not verified the recipient`() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        val share = activity.lifecycleScope.async {
            activity.openTrustedWebActivity(origin, listOf(Uri.parse("content://photos/private.png")))
        }
        shadowOf(Looper.getMainLooper()).idle()

        verify { service.validateRelationship(any(), CustomTabsService.RELATION_HANDLE_ALL_URLS, origin, any()) }
        assertTrue(share.isActive)
        assertNull(shadowOf(app).nextStartedActivity)
        share.cancel()
    }
}
