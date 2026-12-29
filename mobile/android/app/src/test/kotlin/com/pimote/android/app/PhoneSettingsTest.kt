package com.pimote.android.app

import android.content.DialogInterface
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.work.Configuration
import androidx.work.WorkManager
import com.pimote.android.settings.Settings
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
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
import org.robolectric.shadows.ShadowAlertDialog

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
        runBlocking { settings.servers.value.forEach { settings.remove(it.id) } }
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

    @Test fun `a signed out profile requests its own authorization without switching servers`() {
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
            phone.open(launcher.get(), "settings.signIn", JSONObject().put("serverId", home.id))
        }
        val request = shadowOf(app).nextStartedActivity
        assertEquals(SignInActivity::class.java.name, request.component?.className)
        assertEquals(work.id, request.getStringExtra("serverId"))
        assertEquals(home.id, settings.current.value?.id)
    }

    @Test fun `browser and call permission actions are scoped to the launching profile`() = runBlocking {
        val home = settings.save(Settings.Config("https://home.example"))
        val work = settings.save(Settings.Config("https://office.example"))
        settings.select(home.id)
        settings.setSiteCalls(home.id, true)
        settings.setSiteCalls(work.id, true)
        val phone = PhoneSettings(app.container, work)
        val spoof = JSONObject().put("serverId", home.id)
        assertTrue(phone.state.first().getBoolean("siteCalls"))
        phone.open(launcher.get(), "settings.resetCalls", spoof)
        assertFalse(phone.state.first().getBoolean("siteCalls"))
        assertTrue(settings.servers.value.single { it.id == home.id }.siteCalls)
        phone.open(launcher.get(), "settings.browser", spoof)
        assertEquals(work.pimoteOrigin, shadowOf(app).nextStartedActivity.dataString)
        assertEquals(home.id, settings.current.value?.id)
    }

    @Test fun `confirmed sign out revokes access and alerts only on the bound profile`() = runBlocking {
        val home = settings.save(Settings.Config("https://home.example"))
        val work = settings.save(Settings.Config("https://work.example", oauth = true))
        settings.select(home.id)
        settings.setNotifications(work.id, true)
        settings.setSiteCalls(work.id, true)
        val phone = PhoneSettings(app.container, work)
        val action = async(start = CoroutineStart.UNDISPATCHED) {
            phone.open(launcher.get(), "settings.signOut", JSONObject().put("serverId", home.id))
        }
        assertFalse(phone.saved()!!.signedOut)
        ShadowAlertDialog.getLatestAlertDialog().getButton(DialogInterface.BUTTON_POSITIVE).performClick()
        shadowOf(Looper.getMainLooper()).idle()
        action.await()
        val saved = checkNotNull(phone.saved())
        assertTrue(saved.signedOut)
        assertFalse(saved.siteCalls)
        assertFalse(saved.notifications)
        assertEquals(home, settings.current.value)
    }

    @Test fun `only a native selection switches the phone and opens the corresponding web origin`() {
        val (home, work) = runBlocking {
            val home = settings.save(Settings.Config("https://local.example"))
            val work = settings.save(Settings.Config("https://team.example", label = "Team"))
            settings.select(home.id)
            PhoneSettings(app.container, home).open(launcher.get(), "settings.servers", JSONObject().put("serverId", work.id))
            home to work
        }
        val menu = Robolectric.buildActivity(ServerPickerActivity::class.java, shadowOf(app).nextStartedActivity).setup()
        try {
            compose.onNodeWithText("Servers").assertExists()
            assertEquals(home.id, settings.current.value?.id)
            compose.onNodeWithText(work.label).performClick()
            compose.waitUntil(5_000) { compose.runOnIdle { shadowOf(app).peekNextStartedActivity() != null } }
            assertEquals(work.id, settings.current.value?.id)
            val reopen = Robolectric.buildActivity(MainActivity::class.java, shadowOf(app).nextStartedActivity).setup()
            try {
                compose.waitUntil(5_000) { compose.runOnIdle { shadowOf(app).peekNextStartedActivity() != null } }
                assertEquals("${work.pimoteOrigin}?pimoteAndroid=1", shadowOf(app).nextStartedActivity?.dataString)
            } finally {
                reopen.pause().stop().destroy()
            }
        } finally {
            menu.pause().stop().destroy()
        }
    }
}
