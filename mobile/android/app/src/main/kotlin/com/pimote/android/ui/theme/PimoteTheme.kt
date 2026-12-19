package com.pimote.android.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.remember
import androidx.compose.ui.graphics.Color
import com.pimote.android.theme.UiTheme
import com.pimote.android.theme.fallback
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import com.pimote.android.R

private val LocalPimoteColors = staticCompositionLocalOf<PimoteColors> {
    error("PimoteColors not provided. Wrap content in PimoteTheme { … }.")
}
private val LocalPimoteTypography = staticCompositionLocalOf<PimoteTypography> {
    error("PimoteTypography not provided. Wrap content in PimoteTheme { … }.")
}
private val LocalPimoteSpacing = staticCompositionLocalOf<PimoteSpacing> {
    error("PimoteSpacing not provided. Wrap content in PimoteTheme { … }.")
}

/** Static accessors for tokens inside a PimoteTheme tree. */
object PimoteTheme {
    val colors: PimoteColors
        @Composable get() = LocalPimoteColors.current
    val typography: PimoteTypography
        @Composable get() = LocalPimoteTypography.current
    val spacing: PimoteSpacing
        @Composable get() = LocalPimoteSpacing.current
}

@OptIn(androidx.compose.ui.text.ExperimentalTextApi::class)
private val InterFamily = FontFamily(
    Font(R.font.inter_variable),
    Font(R.font.inter_variable, FontWeight.Medium, variationSettings = FontVariation.Settings(FontVariation.weight(500))),
    Font(R.font.inter_variable, FontWeight.SemiBold, variationSettings = FontVariation.Settings(FontVariation.weight(600))),
)
private val JetBrainsMonoFamily = FontFamily(Font(R.font.jetbrainsmono_variable))

private val PimoteTypographyInstance = defaultPimoteTypography(
    interFamily = InterFamily,
    monoFamily = JetBrainsMonoFamily,
)

private fun UiTheme.materialColors(c: PimoteColors) = (if (dark) darkColorScheme() else lightColorScheme()).copy(
    primary = c.primary,
    onPrimary = c.onPrimary,
    primaryContainer = Color(color("accent-surface")),
    onPrimaryContainer = Color(color("accent-foreground")),
    secondary = c.primary,
    onSecondary = c.onPrimary,
    secondaryContainer = c.surfacePlus,
    onSecondaryContainer = Color(color("secondary-foreground")),
    error = c.danger,
    onError = Color(color("error-surface")),
    errorContainer = Color(color("error-surface")),
    onErrorContainer = c.danger,
    background = c.void,
    onBackground = c.ink,
    surface = c.surface,
    onSurface = c.cardInk,
    surfaceTint = Color.Transparent,
    surfaceVariant = Color(color("muted-surface")),
    onSurfaceVariant = c.inkSecondary,
    surfaceContainerLowest = c.void,
    surfaceContainerLow = c.surface,
    surfaceContainer = Color(color("surface-subtle")),
    surfaceContainerHigh = Color(color("popover-surface")),
    surfaceContainerHighest = c.surfacePlus,
    outline = Color(color("input-border")),
    outlineVariant = c.line,
    inverseSurface = c.ink,
    inverseOnSurface = c.void,
    inversePrimary = c.onPrimary,
)

private val PimoteMaterialTypography = Typography(
    displayLarge = PimoteTypographyInstance.callDisplay,
    displayMedium = PimoteTypographyInstance.callDisplay,
    displaySmall = PimoteTypographyInstance.titleLarge,
    headlineLarge = PimoteTypographyInstance.titleLarge,
    headlineMedium = PimoteTypographyInstance.titleLarge,
    headlineSmall = PimoteTypographyInstance.titleMedium,
    titleLarge = PimoteTypographyInstance.titleLarge,
    titleMedium = PimoteTypographyInstance.titleMedium,
    titleSmall = PimoteTypographyInstance.titleMedium,
    bodyLarge = PimoteTypographyInstance.bodyLarge,
    bodyMedium = PimoteTypographyInstance.bodyMedium,
    bodySmall = PimoteTypographyInstance.bodySmall,
    labelLarge = PimoteTypographyInstance.labelMedium,
    labelMedium = PimoteTypographyInstance.labelMedium,
    labelSmall = PimoteTypographyInstance.labelMedium,
)

@Composable
fun PimoteTheme(theme: UiTheme = fallback(isSystemInDarkTheme()), content: @Composable () -> Unit) {
    val colors = remember(theme) { PimoteColors(theme) }
    CompositionLocalProvider(
        LocalPimoteColors provides colors,
        LocalPimoteTypography provides PimoteTypographyInstance,
        LocalPimoteSpacing provides DefaultPimoteSpacing,
    ) {
        MaterialTheme(
            colorScheme = remember(theme) { theme.materialColors(colors) },
            typography = PimoteMaterialTypography,
            content = content,
        )
    }
}
