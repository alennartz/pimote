package com.pimote.android.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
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

private val InterFamily = FontFamily(Font(R.font.inter_variable))
private val JetBrainsMonoFamily = FontFamily(Font(R.font.jetbrainsmono_variable))

private val PimoteTypographyInstance = defaultPimoteTypography(
    interFamily = InterFamily,
    monoFamily = JetBrainsMonoFamily,
)

private val PimoteMaterialColorScheme = darkColorScheme(
    primary = DefaultPimoteColors.indigo,
    onPrimary = DefaultPimoteColors.void,
    error = DefaultPimoteColors.danger,
    onError = DefaultPimoteColors.ink,
    background = DefaultPimoteColors.void,
    onBackground = DefaultPimoteColors.ink,
    surface = DefaultPimoteColors.surface,
    onSurface = DefaultPimoteColors.ink,
    surfaceVariant = DefaultPimoteColors.surfacePlus,
    onSurfaceVariant = DefaultPimoteColors.inkSecondary,
    outline = DefaultPimoteColors.line,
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

/**
 * Root theme. Wraps Material3's [MaterialTheme] (so `MaterialTheme.colorScheme.primary`
 * etc. continue to resolve cleanly) and provides the Pimote-specific tokens via
 * [CompositionLocalProvider]. Dark-only.
 */
@Composable
fun PimoteTheme(content: @Composable () -> Unit) {
    CompositionLocalProvider(
        LocalPimoteColors provides DefaultPimoteColors,
        LocalPimoteTypography provides PimoteTypographyInstance,
        LocalPimoteSpacing provides DefaultPimoteSpacing,
    ) {
        MaterialTheme(
            colorScheme = PimoteMaterialColorScheme,
            typography = PimoteMaterialTypography,
            content = content,
        )
    }
}
