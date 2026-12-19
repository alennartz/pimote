package com.pimote.wear

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import com.pimote.android.theme.decodeTheme
import com.pimote.android.theme.fallback
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = WearApp::class, sdk = [35])
class WatchThemeTest {
    @Test fun offlineWatchKeepsTheSelectedAccentAndReadableTextOnBlack() {
        val app = RuntimeEnvironment.getApplication() as WearApp
        val profile = PhoneSelection("work", "https://example.org", "alex", "direct")
        val light = checkNotNull(decodeTheme(Json.parseToJsonElement("""{
            "id":"work/sky", "colorScheme":"light", "ui":{
                "background":"#ffffffff", "foreground":"#000000ff", "muted-foreground":"#10101033",
                "primary":"#00ffffff", "primary-foreground":"#ffffffff", "card-surface":"#ffffffff"
            }
        }""")))
        app.themes.save(profile.origin, profile.profile, light)
        val colors = WatchPalette(app.cachedTheme(profile))
        assertEquals(Color.Cyan, colors.primary)
        assertEquals(Color.Black, colors.scheme.background)
        assertTrue(colors.surfaceContainer.luminance() < 0.1f)
        fun readable(ink: Color, surface: Color) {
            val a = ink.luminance()
            val b = surface.luminance()
            assertTrue((maxOf(a, b) + 0.05f) / (minOf(a, b) + 0.05f) >= 4.5f)
        }
        readable(colors.onPrimary, colors.primary)
        readable(colors.onPrimaryContainer, colors.primaryContainer)
        for (ink in listOf(colors.onSurface, colors.onSurfaceVariant, colors.primary, colors.error, colors.warning)) {
            readable(ink, colors.surfaceContainer)
        }
        assertEquals(fallback(true), app.cachedTheme(profile.copy(profile = "other")))
        assertEquals(fallback(true), app.cachedTheme(profile.copy(origin = "https://other.org")))
    }
}
