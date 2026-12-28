package com.pimote.android.app

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.work.Configuration
import androidx.work.WorkManager
import com.pimote.android.settings.Settings
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = PimoteApp::class, sdk = [35], qualifiers = "w411dp-h891dp")
class PhoneSettingsTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val app get() = RuntimeEnvironment.getApplication() as PimoteApp
    private val settings get() = app.container.settings
    private val launcher by lazy { Robolectric.buildActivity(ComponentActivity::class.java).setup() }

    @Before fun setup() {
        if (!WorkManager.isInitialized()) WorkManager.initialize(app, Configuration.Builder().build())
    }

    @After fun stop() {
        launcher.pause().stop().destroy()
        app.container.applicationScope.cancel()
    }

    @Test fun `alerts stay bound to the launched profile even after selection and account changes`() = runBlocking {
        val home = settings.save(Settings.Config("https://private.example", user = "personal"))
        val work = settings.save(Settings.Config("https://work.example", user = "dev"))
        val other = settings.save(Settings.Config(work.pimoteOrigin, user = "review"))
        val phone = PhoneSettings(app.container, work)
        settings.setNotifications(work.id, true)
        settings.setNotifications(other.id, true)
        settings.select(home.id)
        val snapshot = phone.state.first()
        assertEquals(work.user, snapshot.getString("user"))
        assertTrue(snapshot.getBoolean("notifications"))
        assertFalse(snapshot.getBoolean("current"))
        assertTrue(snapshot.isNull("watch"))
        for (value in listOf(home.pimoteOrigin, home.user, other.user, home.id, work.id, other.id)) {
            assertFalse(snapshot.toString().contains(value))
        }

        val activity = launcher.get()
        val spoof = JSONObject().put("serverId", other.id).put("user", other.user)
        phone.open(activity, "settings.watch", spoof)
        phone.open(activity, "settings.drive", spoof)
        assertNull(shadowOf(app).nextStartedActivity)
        phone.open(activity, "settings.notifications", spoof.put("enabled", false))
        assertFalse(phone.state.first().getBoolean("notifications"))
        assertTrue(settings.servers.value.single { it.id == other.id }.notifications)
        assertEquals(home.id, settings.current.value?.id)

        settings.remove(work.id)
        val replacement = settings.save(work.copy(id = ""))
        phone.open(activity, "settings.notifications", spoof.put("enabled", true))
        assertEquals(0, phone.state.first().length())
        assertFalse(settings.servers.value.single { it.id == replacement.id }.notifications)
    }

    @Test fun `a signed out profile opens its own native authorization screen and Back returns to the web`() {
        val (home, work) = runBlocking {
            val home = settings.save(Settings.Config("https://home.example"))
            val work = settings.save(Settings.Config("https://office.example", user = "dev", oauth = true, signedOut = true))
            settings.select(home.id)
            home to work
        }
        val phone = PhoneSettings(app.container, work)
        runBlocking {
            phone.open(launcher.get(), "settings.notifications", JSONObject().put("enabled", true))
            val blocked = phone.state.first()
            assertEquals("signedOut", blocked.getString("access"))
            assertTrue(blocked.has("error"))
            assertFalse(blocked.getBoolean("notifications"))
            phone.open(launcher.get(), "settings.profile", JSONObject().put("serverId", home.id))
        }
        val menu = Robolectric.buildActivity(PhoneMenuActivity::class.java, shadowOf(app).nextStartedActivity).setup()
        try {
            compose.onNodeWithText(work.pimoteOrigin).assertExists()
            compose.onNodeWithText("Sign in").assertExists()
            assertEquals(home.id, settings.current.value?.id)
            assertNull(shadowOf(app).nextStartedActivity)
            compose.runOnIdle { menu.get().onBackPressedDispatcher.onBackPressed() }
            assertTrue(menu.get().isFinishing)
        } finally {
            menu.pause().stop().destroy()
        }
    }

    @Test fun `only a native selection switches the phone and opens the corresponding web origin`() {
        val (home, work) = runBlocking {
            val home = settings.save(Settings.Config("https://local.example"))
            val work = settings.save(Settings.Config("https://team.example", label = "Team"))
            settings.select(home.id)
            PhoneSettings(app.container, home).open(launcher.get(), "settings.servers", JSONObject().put("serverId", work.id))
            home to work
        }
        val menu = Robolectric.buildActivity(PhoneMenuActivity::class.java, shadowOf(app).nextStartedActivity).setup()
        try {
            compose.onNodeWithText("Manage servers").assertExists()
            assertEquals(home.id, settings.current.value?.id)
            compose.onNodeWithText(work.label).performClick()
            compose.waitUntil(5_000) { compose.runOnIdle { shadowOf(app).peekNextStartedActivity() != null } }
            assertEquals(work.id, settings.current.value?.id)
            val reopen = Robolectric.buildActivity(MainActivity::class.java, shadowOf(app).nextStartedActivity).setup()
            try {
                compose.waitUntil(5_000) { compose.runOnIdle { shadowOf(app).peekNextStartedActivity() != null } }
                assertEquals(work.pimoteOrigin, shadowOf(app).nextStartedActivity?.dataString)
            } finally {
                reopen.pause().stop().destroy()
            }
        } finally {
            menu.pause().stop().destroy()
        }
    }
}
