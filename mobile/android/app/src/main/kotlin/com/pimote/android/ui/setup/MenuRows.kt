package com.pimote.android.ui.setup

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.painter.Painter
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pimote.android.ui.theme.PimoteTheme

@Composable
internal fun MenuHeader(
    title: String,
    back: (() -> Unit)?,
    enabled: Boolean = true,
    actions: @Composable () -> Unit = {},
) {
    Surface(color = PimoteTheme.colors.void) {
        Column {
            Box(Modifier.fillMaxWidth().heightIn(min = 56.dp), contentAlignment = Alignment.Center) {
                if (back != null) {
                    IconButton(back, Modifier.align(Alignment.CenterStart), enabled = enabled) {
                        Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, contentDescription = "Back")
                    }
                }
                Text(title, Modifier.padding(horizontal = 48.dp).semantics { heading() },
                    style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.SemiBold,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                Box(Modifier.align(Alignment.CenterEnd)) { actions() }
            }
            Rule()
        }
    }
}

@Composable
internal fun MenuGroup(title: String? = null, content: @Composable () -> Unit) {
    val colors = PimoteTheme.colors
    Column(verticalArrangement = Arrangement.spacedBy(7.dp)) {
        if (title != null) {
            Text(title, Modifier.padding(start = 4.dp).semantics { heading() }, color = colors.inkSecondary,
                style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, fontSize = 13.sp)
        }
        Surface(shape = RoundedCornerShape(14.dp), color = colors.surface, border = BorderStroke(1.dp, colors.line)) {
            Column(Modifier.fillMaxWidth()) { content() }
        }
    }
}

@Composable
internal fun Rule() = HorizontalDivider(color = PimoteTheme.colors.line)

@Composable
internal fun MenuRow(
    label: String,
    icon: Painter,
    detail: String? = null,
    enabled: Boolean = true,
    selected: Boolean? = null,
    onClick: () -> Unit,
) {
    val colors = PimoteTheme.colors
    val action = if (selected == null) Modifier.clickable(enabled, role = Role.Button, onClick = onClick)
        else Modifier.selectable(selected, enabled, Role.RadioButton, onClick = onClick)
    SettingRow(label, icon, detail, action, enabled) {
        if (selected == true) Icon(Icons.Default.Check, null, Modifier.size(18.dp), tint = colors.indigo)
        if (selected == null) {
            Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, Modifier.size(18.dp), tint = colors.inkSecondary)
        }
    }
}

@Composable
internal fun SettingRow(
    label: String,
    icon: Painter,
    detail: String?,
    modifier: Modifier,
    enabled: Boolean,
    trailing: @Composable () -> Unit,
) {
    val colors = PimoteTheme.colors
    Row(
        modifier.fillMaxWidth().heightIn(min = 48.dp).padding(12.dp).alpha(if (enabled) 1f else 0.55f),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(icon, null, Modifier.size(20.dp), tint = colors.indigo)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(label, style = MaterialTheme.typography.bodyMedium, fontSize = 15.sp,
                fontWeight = FontWeight.Medium, color = colors.cardInk)
            if (!detail.isNullOrBlank()) Hint(detail)
        }
        trailing()
    }
}

@Composable
internal fun Hint(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = PimoteTheme.colors.inkSecondary)
}
