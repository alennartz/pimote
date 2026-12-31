package com.pimote.android.app

import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import android.os.Looper
import androidx.browser.customtabs.CustomTabsService
import androidx.work.Configuration
import androidx.work.WorkManager
import com.pimote.android.settings.Settings
import io.mockk.coEvery
import io.mockk.mockkObject
import io.mockk.unmockkObject
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONObject
import org.junit.After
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
class PhoneSignInTest {
    private val app get() = RuntimeEnvironment.getApplication() as PimoteApp
    private val settings get() = app.container.settings
    private val browser = ComponentName("com.android.chrome", "BrowserService")
    private val launcher get() = Intent(app, MainActivity::class.java).setAction(Intent.ACTION_MAIN)
        .addCategory(Intent.CATEGORY_LAUNCHER)
    private val main get() = shadowOf(Looper.getMainLooper())

    @Before fun setUp() {
        if (!WorkManager.isInitialized()) WorkManager.initialize(app, Configuration.Builder().build())
        shadowOf(app.packageManager).apply {
            addServiceIfNotPresent(browser)
            addIntentFilterForService(browser, IntentFilter(CustomTabsService.ACTION_CUSTOM_TABS_CONNECTION).apply {
                addCategory(CustomTabsService.TRUSTED_WEB_ACTIVITY_CATEGORY)
                addCategory(CustomTabsService.CATEGORY_AUTH_TAB)
            })
        }
        shadowOf(app).declareActionUnbindable(CustomTabsService.ACTION_CUSTOM_TABS_CONNECTION)
        val access = app.container.access
        mockkObject(access)
        coEvery { access.needsSignIn(any()) } returns true
        coEvery { access.signIn(any(), any()) } coAnswers {
            val authorize = arg<suspend (HttpUrl) -> String>(1)
            authorize("${arg<Settings.Config>(0).pimoteOrigin}/authorize".toHttpUrl())
            Unit
        }
    }

    @After fun stop() {
        app.container.applicationScope.cancel()
        runBlocking { settings.servers.value.forEach { settings.remove(it.id) } }
        unmockkObject(app.container.access)
    }

    @Test fun `an alert authorizes its own server once and still opens the conversation after rotation and cancellation`() {
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val home = runBlocking {
            settings.save(Settings.Config("https://personal-alerts.example")).also { settings.select(it.id) }
        }
        val work = runBlocking {
            val server = settings.save(Settings.Config("https://office-alerts.example", oauth = true))
            settings.setNotifications(server.id, true)
            server.copy(notifications = true)
        }
        app.container.tray.receive(work, JSONObject().put("user", work.user).put("notificationId", 1)
            .put("reason", "idle").put("conversationId", "A+&?").put("conversationName", "Task")
            .put("workspaceName", "Project").put("workspacePath", "/my repo"))
        val notification = app.getSystemService(NotificationManager::class.java)!!.activeNotifications.single().notification
        val launch = shadowOf(notification.contentIntent).savedIntent
        val activity = Robolectric.buildActivity(MainActivity::class.java, launch).setup()
        try {
            main.idle()
            val auth = shadowOf(app).nextStartedActivityForResult
            assertEquals("${work.pimoteOrigin}/authorize", auth.intent.dataString)
            activity.recreate()
            main.idle()
            assertNull(shadowOf(app).nextStartedActivityForResult)
            activity.get().activityResultRegistry.dispatchResult(auth.requestCode, Activity.RESULT_CANCELED, null)
            main.idle()
            val url = shadowOf(app).nextStartedActivityForResult.intent.data!!
            assertEquals("office-alerts.example", url.host)
            assertEquals("A+&?", url.getQueryParameter("conversationId"))
            assertEquals("/my repo", url.getQueryParameter("workspacePath"))
            assertEquals(home.id, settings.current.value?.id)
            activity.pause().resume()
            main.idle()
            assertTrue(activity.get().isFinishing)
            assertNull(shadowOf(app).nextStartedActivityForResult)
        } finally {
            activity.pause().stop().destroy()
        }
    }

    @Test fun `manual sign-in returns to the calling page after rotation and cancellation`() {
        val server = runBlocking { settings.save(Settings.Config("https://work.example", oauth = true, signedOut = true)) }
        val intent = Intent(app, SignInActivity::class.java).putExtra("serverId", server.id)
        val activity = Robolectric.buildActivity(SignInActivity::class.java, intent).setup()
        try {
            main.idle()
            val auth = shadowOf(app).nextStartedActivityForResult
            assertEquals("${server.pimoteOrigin}/authorize", auth.intent.dataString)
            activity.recreate()
            main.idle()
            activity.get().activityResultRegistry.dispatchResult(auth.requestCode, Activity.RESULT_CANCELED, null)
            main.idle()
            assertTrue(activity.get().isFinishing)
            assertNull(shadowOf(app).nextStartedActivityForResult)
        } finally {
            activity.pause().stop().destroy()
        }
    }

    @Test fun `launcher never prompts for direct servers or after explicit sign-out`() {
        val direct = runBlocking {
            settings.save(Settings.Config("https://direct.example")).also { settings.select(it.id) }
        }
        val activity = Robolectric.buildActivity(MainActivity::class.java, launcher).setup()
        try {
            main.idle()
            assertEquals("${direct.pimoteOrigin}?pimoteAndroid=1", shadowOf(app).nextStartedActivity?.dataString)
            val signedOut = runBlocking {
                val server = settings.save(Settings.Config("https://signed-out.example", oauth = true))
                app.container.access.signOut(server)
                settings.select(server.id)
                server
            }
            activity.pause().newIntent(launcher).resume()
            main.idle()
            assertEquals("${signedOut.pimoteOrigin}?pimoteAndroid=1", shadowOf(app).nextStartedActivity?.dataString)
            assertNull(shadowOf(app).nextStartedActivity)
        } finally {
            activity.pause().stop().destroy()
        }
    }

    @Test fun `launcher checks the grant on each new open but never prompts on refresh success or network failure`() {
        val server = runBlocking {
            settings.save(Settings.Config("https://login.example", oauth = true)).also { settings.select(it.id) }
        }
        coEvery { app.container.access.needsSignIn(server) } returns false andThenThrows
            IllegalStateException("offline") andThen true
        val activity = Robolectric.buildActivity(MainActivity::class.java, launcher).setup()
        try {
            main.idle()
            assertEquals("${server.pimoteOrigin}?pimoteAndroid=1", shadowOf(app).nextStartedActivity?.dataString)
            activity.pause().newIntent(launcher).resume()
            main.idle()
            assertEquals("${server.pimoteOrigin}?pimoteAndroid=1", shadowOf(app).nextStartedActivity?.dataString)
            activity.pause().newIntent(launcher).resume()
            main.idle()
            assertEquals("${server.pimoteOrigin}/authorize", shadowOf(app).nextStartedActivity?.dataString)
            assertNull(shadowOf(app).nextStartedActivity)
        } finally {
            activity.pause().stop().destroy()
        }
    }
}
