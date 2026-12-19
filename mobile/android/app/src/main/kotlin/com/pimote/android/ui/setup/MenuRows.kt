package com.pimote.android.ui.setup

import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pimote.android.R
import com.pimote.android.ui.theme.PimoteTheme

@Composable
internal fun MenuHeader(
    title: String,
    back: (() -> Unit)? = null,
    enabled: Boolean = true,
    actions: @Composable () -> Unit = {},
) {
    val colors = PimoteTheme.colors
    Surface(color = colors.void, contentColor = colors.ink) {
        Column {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(start = if (back == null) 16.dp else 6.dp, end = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (back != null) IconButton(back, enabled = enabled) {
                    Icon(painterResource(R.drawable.lu_arrow_left), "Back")
                }
                Text(title, Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.bodyLarge,
                    fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                actions()
            }
            Rule()
        }
    }
}

@Composable
internal fun ChoiceBar(
    first: String,
    second: String,
    secondSelected: Boolean,
    enabled: Boolean = true,
    select: (Boolean) -> Unit,
) {
    val colors = PimoteTheme.colors
    Row(Modifier.fillMaxWidth().selectableGroup().background(colors.surfacePlus, RoundedCornerShape(11.dp)).padding(3.dp)) {
        listOf(first, second).forEachIndexed { index, label ->
            val selected = secondSelected == (index == 1)
            Text(label, Modifier.weight(1f).clip(RoundedCornerShape(9.dp))
                .background(if (selected) colors.surface else Color.Transparent)
                .selectable(selected, enabled, Role.Tab) { select(index == 1) }
                .padding(horizontal = 4.dp, vertical = 12.dp),
                style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium,
                textAlign = TextAlign.Center, color = if (selected) colors.cardInk else colors.inkSecondary)
        }
    }
}

@Composable
internal fun GroupLabel(title: String) {
    Text(title, Modifier.padding(start = 3.dp, bottom = 8.dp).semantics { heading() },
        color = PimoteTheme.colors.inkSecondary, style = MaterialTheme.typography.bodySmall,
        fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium)
}

@Composable
internal fun MenuGroup(title: String? = null, content: @Composable () -> Unit) {
    val colors = PimoteTheme.colors
    Column {
        if (title != null) GroupLabel(title)
        Surface(shape = RoundedCornerShape(14.dp), color = colors.surface, contentColor = colors.cardInk,
            border = BorderStroke(1.dp, colors.line)) {
            Column(Modifier.fillMaxWidth()) { content() }
        }
    }
}

@Composable
internal fun Rule() = HorizontalDivider(color = PimoteTheme.colors.line)

@Composable
internal fun MenuRow(
    label: String,
    @DrawableRes icon: Int,
    detail: String? = null,
    enabled: Boolean = true,
    selected: Boolean? = null,
    @DrawableRes arrow: Int = R.drawable.lu_chevron_right,
    onClick: () -> Unit,
) {
    val colors = PimoteTheme.colors
    val action = if (selected == null) Modifier.clickable(enabled, role = Role.Button, onClick = onClick)
        else Modifier.selectable(selected, enabled, Role.RadioButton, onClick = onClick)
    SettingRow(label, icon, detail, action, enabled) {
        if (selected == true) Icon(painterResource(R.drawable.lu_check), null, tint = colors.accent)
        if (selected == null) Icon(painterResource(arrow), null, Modifier.size(16.dp), tint = colors.inkSecondary)
    }
}

@Composable
internal fun SettingRow(
    label: String,
    @DrawableRes icon: Int,
    detail: String? = null,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    trailing: @Composable () -> Unit = {},
) {
    val colors = PimoteTheme.colors
    Row(
        modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = 13.dp, vertical = 11.dp)
            .alpha(if (enabled) 1f else 0.55f),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(painterResource(icon), null, tint = colors.accent)
        Column(Modifier.weight(1f)) {
            Text(label, style = MaterialTheme.typography.bodyMedium, fontSize = 15.sp, lineHeight = 21.sp,
                fontWeight = FontWeight.Medium, color = colors.cardInk, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (!detail.isNullOrBlank()) Hint(detail)
        }
        trailing()
    }
}

@Composable
internal fun Hint(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = PimoteTheme.colors.inkSecondary,
        fontSize = 13.sp, lineHeight = 20.sp)
}
