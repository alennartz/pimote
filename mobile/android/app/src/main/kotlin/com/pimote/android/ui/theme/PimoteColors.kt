package com.pimote.android.ui.theme

import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.luminance
import com.pimote.android.theme.UiTheme

@Immutable
class PimoteColors(theme: UiTheme) {
    val dark = theme.dark
    val themeName = theme.id.substringAfter('/').split('-').joinToString(" ") { it.replaceFirstChar(Char::uppercase) }
    val void = Color(theme.color("background"))
    val surface = Color(theme.color("card-surface"))
    val surfacePlus = Color(theme.color("secondary-surface"))
    val sunken = lerp(void, Color(theme.color("surface-sunken")), 0.55f)
    val ink = Color(theme.color("foreground"))
    val cardInk = Color(theme.color("card-foreground"))
    val inkSecondary = Color(theme.color("muted-foreground"))
    val inkDisabled = ink.copy(alpha = 0.44f)
    val line = Color(theme.color("border"))
    val primary = Color(theme.color("primary"))
    val onPrimary = Color(theme.color("primary-foreground"))
    val accent = Color(theme.color("status-active"))
    val active = Color(theme.color("status-connected"))
    val warning = Color(theme.color("warning"))
    val onWarning = Color(theme.color("warning-foreground"))
    val danger = Color(theme.color("error-foreground"))
    val destructive = Color(theme.color("destructive"))
    val onDestructive = if (destructive.luminance() > 0.179f) Color.Black else Color.White
    val idle = inkSecondary
}
