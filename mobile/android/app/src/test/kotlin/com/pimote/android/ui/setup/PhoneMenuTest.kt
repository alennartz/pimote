package com.pimote.android.ui.setup

import android.content.Intent
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.pimote.android.app.MainActivity
import com.pimote.android.app.PimoteApp
import com.pimote.android.settings.Settings
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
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
    fun `launcher verifies the selected server, recovers to the menu and follows the new selection`() {
        val app = RuntimeEnvironment.getApplication() as PimoteApp
        val settings = app.container.settings
        val home = runBlocking { settings.save(Settings.Config("https://home.example", label = "Home", oauth = true)) }
        val work = runBlocking { settings.save(Settings.Config("https://work.example", label = "Work", oauth = true)) }
        runBlocking { settings.select(home.id) }
        val launch = Intent(app, MainActivity::class.java).setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val activity = Robolectric.buildActivity(MainActivity::class.java, launch).setup()
        fun back() = compose.runOnIdle { activity.get().onBackPressedDispatcher.onBackPressed() }
        try {
            // No TWA provider is installed. Native sign-in must not gate the web launch.
            compose.onNodeWithText("Couldn’t verify Home").assertExists()
            compose.onNodeWithText("Menu").performClick()
            compose.onNodeWithText("Return to Pimote").assertExists()
            compose.onNodeWithText("Drive").assertExists()
            compose.onNodeWithText("Sign in").assertDoesNotExist()
            compose.onNodeWithText("Notifications").assertDoesNotExist()
            compose.onNodeWithText("Calls").performClick()
            compose.onNodeWithText("Sign in").assertExists()
            compose.onNodeWithText("Notifications").assertExists()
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
            compose.onNodeWithText("Couldn’t verify Work").assertExists()
            compose.onNodeWithText("Open in browser").performClick()
            assertEquals(work.pimoteOrigin, shadowOf(activity.get()).nextStartedActivity?.dataString)
            back()
            assertTrue(activity.get().isFinishing)
        } finally {
            activity.pause().stop().destroy()
            app.container.applicationScope.cancel()
        }
    }
}
