package com.pimote.android.ui.theme

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import com.pimote.android.app.PimoteApp
import com.pimote.android.settings.Settings
import com.pimote.android.theme.ThemeCache
import com.pimote.android.theme.fallback
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = PimoteApp::class, sdk = [35])
class PhoneThemeTest {
    @get:Rule val compose = createEmptyComposeRule()

    @Test
    fun `offline profile switch updates the menu but the active call follows its original profile`() {
        val app = RuntimeEnvironment.getApplication() as PimoteApp
        val settings = app.container.settings
        val origin = "https://example.org"
        val first = runBlocking { settings.save(Settings.Config(origin, user = "alice", oauth = true)) }
        val second = runBlocking { settings.save(Settings.Config(origin, user = "bob", oauth = true)) }
        runBlocking { settings.select(first.id) }
        val cache = ThemeCache(app)
        val dark = fallback(true)
        val light = fallback(false)
        cache.save(origin, "alice", dark)
        cache.save(origin, "bob", light)
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        try {
            var menu = 0
            var call = 0
            controller.get().setContent {
                PhoneTheme(app.container, directoryOpen = false) {
                    val background = MaterialTheme.colorScheme.background
                    SideEffect { menu = background.toArgb() }
                }
                PhoneTheme(app.container, directoryOpen = true, callServerId = first.id) {
                    val background = PimoteTheme.colors.void
                    SideEffect { call = background.toArgb() }
                }
            }
            compose.runOnIdle { assertEquals(dark.color("background"), menu) }
            runBlocking { settings.select(second.id) }
            compose.runOnIdle {
                assertEquals(light.color("background"), menu)
                assertEquals(dark.color("background"), call)
                cache.save(origin, "alice", light)
            }
            compose.waitUntil { call == light.color("background") }
        } finally {
            controller.pause().stop().destroy()
            app.container.applicationScope.cancel()
        }
    }
}
