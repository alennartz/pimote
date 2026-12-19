package com.pimote.android.ui.components

import androidx.compose.foundation.clickable
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import com.pimote.android.R
import com.pimote.android.ui.setup.SettingRow
import com.pimote.android.ui.theme.PimoteTheme

enum class ContactKind { Workspace, Session }

@Composable
fun ContactRow(title: String, subtitle: String, kind: ContactKind, onTap: () -> Unit) {
    val icon = when (kind) {
        ContactKind.Workspace -> R.drawable.ic_folder_outlined
        ContactKind.Session -> R.drawable.ic_chat_bubble_outlined
    }
    Surface(color = PimoteTheme.colors.surface) {
        SettingRow(title, painterResource(icon), subtitle,
            Modifier.clickable(role = Role.Button, onClickLabel = "Call", onClick = onTap), enabled = true) {
            Icon(painterResource(R.drawable.ic_call_outlined), null, tint = PimoteTheme.colors.inkSecondary)
        }
    }
}
