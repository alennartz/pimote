package com.pimote.android.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pimote.android.R
import com.pimote.android.ui.theme.PimoteTheme

@Composable
internal fun SearchField(value: String, change: (String) -> Unit, hint: String, modifier: Modifier = Modifier) {
    Field(value, change, hint, hint, modifier, search = true)
}

@Composable
internal fun PimoteOutlinedTextField(
    value: String,
    onValueChange: (String) -> Unit,
    label: String,
    placeholder: String,
    enabled: Boolean,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
) {
    Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Text(label, color = PimoteTheme.colors.cardInk, style = PimoteTheme.typography.bodyMedium,
            fontSize = 13.sp, fontWeight = FontWeight.Medium)
        Field(value, onValueChange, label, placeholder, enabled = enabled, keyboardOptions = keyboardOptions)
    }
}

@Composable
private fun Field(
    value: String,
    change: (String) -> Unit,
    label: String,
    hint: String,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    search: Boolean = false,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
) {
    val colors = PimoteTheme.colors
    val shape = RoundedCornerShape(11.dp)
    var focused by remember { mutableStateOf(false) }
    val style = PimoteTheme.typography.bodyMedium.copy(fontSize = 15.sp, lineHeight = 21.sp)
    BasicTextField(
        value, change,
        modifier.fillMaxWidth().onFocusChanged { focused = it.isFocused }
            .semantics { contentDescription = label }
            .background(colors.surface, shape)
            .border(if (focused) 2.dp else 1.dp, if (focused) colors.accent else colors.line, shape),
        enabled = enabled, singleLine = true, keyboardOptions = keyboardOptions,
        textStyle = style.copy(color = if (enabled) colors.cardInk else colors.inkSecondary),
        cursorBrush = SolidColor(colors.accent),
    ) { field ->
        Row(Modifier.heightIn(min = 46.dp).padding(start = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
            if (search) Icon(painterResource(R.drawable.lu_search), null, tint = colors.inkSecondary)
            Box(Modifier.weight(1f).padding(vertical = 8.dp), contentAlignment = Alignment.CenterStart) {
                if (value.isEmpty()) Text(hint, color = colors.inkSecondary, style = style,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                field()
            }
            if (search && value.isNotEmpty()) IconButton(onClick = { change("") }) {
                Icon(painterResource(R.drawable.lu_x), "Clear search", tint = colors.inkSecondary)
            } else Spacer(Modifier.width(2.dp))
        }
    }
}
