package com.pimote.android.ui.setup

import android.content.Intent
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.work.Configuration
import androidx.work.WorkManager
import com.pimote.android.app.MainActivity
import com.pimote.android.app.PimoteApp
import com.pimote.android.settings.Settings
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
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
class ServerPickerTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val app get() = RuntimeEnvironment.getApplication() as PimoteApp
    private val settings get() = app.container.settings
    private val launcher get() = Intent(app, MainActivity::class.java).setAction(Intent.ACTION_MAIN)
        .addCategory(Intent.CATEGORY_LAUNCHER)

    @Before fun setUp() {
        if (!WorkManager.isInitialized()) WorkManager.initialize(app, Configuration.Builder().build())
        runBlocking {
            settings.loaded.first { it }
            settings.servers.value.forEach { settings.remove(it.id) }
        }
    }

    @After fun stop() = app.container.applicationScope.cancel()

    private fun withPhone(intent: Intent = Intent(app, MainActivity::class.java), test: () -> Unit) {
        val activity = Robolectric.buildActivity(MainActivity::class.java, intent).setup()
        try {
            test()
        } finally {
            activity.pause().stop().destroy()
        }
    }

    private fun nextDestination(): String? {
        compose.waitUntil(5_000) { compose.runOnIdle { shadowOf(app).peekNextStartedActivity() != null } }
        val destination = checkNotNull(shadowOf(app).nextStartedActivity?.data)
        assertEquals("1", destination.getQueryParameter("pimoteAndroid"))
        return destination.buildUpon().clearQuery().build().toString()
    }

    @Test fun `first setup opens the saved server immediately`() {
        withPhone(launcher) {
            compose.onNodeWithContentDescription("Pimote server URL").performTextReplacement("https://first.example/")
            compose.onNodeWithText("Save server").performScrollTo().performClick()
            assertEquals("https://first.example", nextDestination())
            assertEquals("https://first.example", settings.current.value?.pimoteOrigin)
        }
    }

    @Test fun `edit and remove another server without switching`() {
        val home = runBlocking { settings.save(Settings.Config("https://personal.example", label = "Personal")) }
        val work = runBlocking { settings.save(Settings.Config("https://office.example", label = "Office")) }
        withPhone {
            compose.onNodeWithContentDescription("Edit Office,", substring = true).performClick()
            compose.onNodeWithContentDescription("Name on this phone (optional)").performTextReplacement("Work")
            compose.onNodeWithText("Save server").performScrollTo().performClick()
            compose.waitUntil(5_000) { compose.onAllNodesWithText("Servers").fetchSemanticsNodes().isNotEmpty() }
            assertEquals(home.id, settings.current.value?.id)
            assertEquals("Work", settings.servers.value.single { it.id == work.id }.label)
            compose.onNodeWithContentDescription("Edit Work,", substring = true).performClick()
            compose.onNodeWithText("Remove server").performScrollTo().performClick()
            compose.onNodeWithText("Remove").performClick()
            compose.waitUntil(5_000) { settings.servers.value == listOf(home) }
            assertEquals(home.id, settings.current.value?.id)
        }
    }

    @Test fun `selecting a saved server opens it without requiring native sign in`() {
        runBlocking { settings.save(Settings.Config("https://home.example", label = "Home")) }
        val work = runBlocking { settings.save(Settings.Config("https://work.example", label = "Work", oauth = true)) }
        withPhone {
            compose.onNodeWithText("Work").performClick()
            assertEquals(work.pimoteOrigin, nextDestination())
            assertEquals(work.id, settings.current.value?.id)
        }
    }

    @Test fun `returning from the fallback browser closes the launcher`() {
        val home = runBlocking { settings.save(Settings.Config("https://home.example", oauth = true)) }
        val activity = Robolectric.buildActivity(MainActivity::class.java, launcher).setup()
        try {
            assertEquals(home.pimoteOrigin, nextDestination())
            activity.pause().resume()
            assertTrue(activity.get().isFinishing)
        } finally {
            activity.pause().stop().destroy()
        }
    }
}
