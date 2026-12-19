package com.pimote.wear

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.luminance
import androidx.wear.compose.material3.ColorScheme
import androidx.wear.compose.material3.MaterialTheme
import com.pimote.android.theme.UiTheme
import com.pimote.android.theme.fallback

// Keep the OLED canvas black even for light themes. A luminance floor of .36 over
// surfaces capped at .04 gives small text at least 4.5:1 contrast on every card.
private fun Color.readable(minimum: Float = 0.36f): Color {
    var color = this
    while (color.luminance() < minimum) color = Color.White.copy(alpha = 0.1f).compositeOver(color)
    return color
}

private fun Color.surface(): Color {
    var color = readable(0.015f)
    while (color.luminance() > 0.04f) color = Color.Black.copy(alpha = 0.1f).compositeOver(color)
    return color
}

internal class WatchPalette(private val theme: UiTheme) {
    private fun token(name: String) = Color(theme.color(name)).compositeOver(Color.Black)

    val primary = token("primary").readable()
    val onPrimary = token("primary-foreground").takeIf {
        (primary.luminance() + 0.05f) / (it.luminance() + 0.05f) >= 4.5f
    } ?: Color.Black
    val primaryContainer = primary.copy(alpha = 0.3f).compositeOver(Color.Black).surface()
    val onPrimaryContainer = token("accent-foreground").readable(0.7f)
    val surfaceContainer = token("card-surface").surface()
    val onSurface = token("foreground").readable(0.7f)
    val onSurfaceVariant = token("muted-foreground").readable()
    val error = token("destructive").readable()
    val warning = token("warning").readable()
    val success = token("status-connected").readable()
    val link = token("link").readable()
    val chart = token("chart-1").readable()

    val scheme = ColorScheme(
        background = Color.Black,
        onBackground = onSurface,
        primary = primary,
        primaryDim = primary,
        onPrimary = onPrimary,
        primaryContainer = primaryContainer,
        onPrimaryContainer = onPrimaryContainer,
        surfaceContainer = surfaceContainer,
        surfaceContainerLow = token("surface-sunken").surface(),
        surfaceContainerHigh = token("surface-raised").surface(),
        onSurface = onSurface,
        onSurfaceVariant = onSurfaceVariant,
        error = error,
    )
}

internal val LocalWatchPalette = staticCompositionLocalOf { WatchPalette(fallback(dark = true)) }

@Composable
internal fun WatchTheme(theme: UiTheme = fallback(dark = true), content: @Composable () -> Unit) {
    val palette = remember(theme) { WatchPalette(theme) }
    CompositionLocalProvider(LocalWatchPalette provides palette) {
        MaterialTheme(colorScheme = palette.scheme, content = content)
    }
}
