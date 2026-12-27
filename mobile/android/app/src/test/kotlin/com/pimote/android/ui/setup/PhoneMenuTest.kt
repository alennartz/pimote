package com.pimote.android.ui.setup

import android.app.NotificationManager
import android.content.Intent
import android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.work.Configuration
import androidx.work.WorkManager
import com.pimote.android.app.MainActivity
import com.pimote.android.app.PimoteApp
import com.pimote.android.settings.Settings
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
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
class PhoneMenuTest {
    @get:Rule val compose = createEmptyComposeRule()

    @Test
    fun `notifications can be turned on for another server without changing the active server`() {
        val app = RuntimeEnvironment.getApplication() as PimoteApp
        val settings = app.container.settings
        shadowOf(app.getSystemService(NotificationManager::class.java)).setNotificationsEnabled(false)
        if (!WorkManager.isInitialized()) WorkManager.initialize(app, Configuration.Builder().build())
        val (home, work) = runBlocking {
            val home = settings.save(Settings.Config("https://personal.example", label = "Personal"))
            val work = settings.save(Settings.Config("https://office.example", label = "Office"))
            settings.select(home.id)
            home to work
        }
        val activity = Robolectric.buildActivity(MainActivity::class.java, Intent(app, MainActivity::class.java)).setup()
        try {
            compose.onNodeWithContentDescription("Settings").performClick()
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("Not allowed for Pimote").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("Notification permission").performScrollTo().performClick()
            assertEquals(ACTION_APP_NOTIFICATION_SETTINGS, shadowOf(activity.get()).nextStartedActivity?.action)
            compose.onNodeWithText("Office").performScrollTo().performClick()
            compose.onNodeWithText("Alerts for Office").assertExists()
            compose.onNodeWithText("Notification permission").assertDoesNotExist()
            compose.onNodeWithText("Notifications").performClick()
            compose.waitUntil(5_000) { settings.servers.value.single { it.id == work.id }.notifications }
            assertEquals(home.id, settings.current.value?.id)
            assertFalse(settings.servers.value.single { it.id == home.id }.notifications)
        } finally {
            activity.pause().stop().destroy()
            app.container.applicationScope.cancel()
        }
    }

    @Test
    fun `launcher falls back to the browser without a TWA provider and follows the selected server`() {
        val app = RuntimeEnvironment.getApplication() as PimoteApp
        val settings = app.container.settings
        val home = runBlocking { settings.save(Settings.Config("https://home.example", label = "Home", oauth = true)) }
        val work = runBlocking { settings.save(Settings.Config("https://work.example", label = "Work", oauth = true)) }
        runBlocking { settings.select(home.id) }
        val launch = Intent(app, MainActivity::class.java).setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val activity = Robolectric.buildActivity(MainActivity::class.java, launch).setup()
        fun back() = compose.runOnIdle { activity.get().onBackPressedDispatcher.onBackPressed() }
        fun nextDestination(): String? {
            compose.waitUntil(5_000) { compose.runOnIdle { shadowOf(app).peekNextStartedActivity() != null } }
            return shadowOf(app).nextStartedActivity?.dataString
        }
        try {
            // No TWA provider is installed. Native sign-in must not gate the web launch.
            assertEquals(home.pimoteOrigin, nextDestination())
            activity.pause().resume()
            compose.onNodeWithText("Return to Pimote").assertExists()
            compose.onNodeWithText("Drive").assertExists()
            compose.onNodeWithText("Sign in").assertDoesNotExist()
            compose.onNodeWithText("Notifications").assertDoesNotExist()
            compose.onNodeWithText("Calls").performClick()
            compose.onNodeWithText("Sign in").assertExists()
            compose.onNodeWithText("Alerts for Home").assertExists()
            compose.onNodeWithText("Sign in to enable").assertExists()
            compose.onNodeWithText("Notifications").assertIsEnabled().assertHasClickAction()
            back()

            compose.onNodeWithContentDescription("Settings").performClick()
            compose.onNodeWithText("Profile").performClick()
            compose.onNodeWithText("Open in browser").assertExists()
            back()
            back()
            compose.onNodeWithText("Default profile").performClick()
            compose.onNodeWithText("Work").performClick()
            compose.waitUntil(5_000) { compose.onAllNodesWithText("Return to Pimote").fetchSemanticsNodes().isNotEmpty() }
            assertEquals(work.id, settings.current.value?.id)
            compose.onNodeWithText("Return to Pimote").performClick()
            assertEquals(work.pimoteOrigin, nextDestination())
            activity.pause().resume()
            back()
            assertTrue(activity.get().isFinishing)
        } finally {
            activity.pause().stop().destroy()
            app.container.applicationScope.cancel()
        }
    }
}
