package com.pimote.android.car

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.car.app.connection.CarConnection
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import com.pimote.android.R
import com.pimote.android.call.CallState
import com.pimote.android.net.WsState
import com.pimote.android.shortcuts.voiceTarget
import com.pimote.android.ui.components.PimoteButton
import com.pimote.android.ui.contacts.ContactsViewModel
import com.pimote.android.ui.theme.PimoteTheme
import kotlinx.coroutines.launch

internal fun Context.driveLauncher() = ComponentName(this, "$packageName.car.DriveLauncher")

/** The separate launcher is opt-in. Connecting a car or opening the regular app never dials. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun DriveSheet(viewModel: ContactsViewModel, onClose: () -> Unit) {
    val context = LocalContext.current
    val colors = PimoteTheme.colors
    val fonts = PimoteTheme.typography
    val space = PimoteTheme.spacing
    val book by viewModel.directory.collectAsState()
    val connection by viewModel.carConnection.collectAsState()
    val ws by viewModel.wsState.collectAsState()
    val call by viewModel.call.collectAsState()
    val projected = connection == CarConnection.CONNECTION_TYPE_PROJECTION
    val scope = rememberCoroutineScope()
    var placing by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var shortcut by remember {
        mutableStateOf(context.packageManager.getComponentEnabledSetting(context.driveLauncher()) == PackageManager.COMPONENT_ENABLED_STATE_ENABLED)
    }
    val target = remember(book) { book.voiceTarget("") }
    val permission = context.missingCallPermission()
    val unavailable = when {
        call !is CallState.Idle && call !is CallState.Ended -> "Already on a call"
        permission != null -> "Allow $permission on your phone"
        ws != WsState.Connected -> "Waiting for the server"
        book.voiceSupported == false -> "Enable voice mode on your server"
        book.voiceSupported == null || !book.profileLoaded -> "Finding your sessions…"
        target?.loading == true -> "Checking this session…"
        target == null -> "Open a session to start a drive call"
        target.busy -> "Session busy · Choose another session in the car"
        else -> null
    }
    ModalBottomSheet(
        onDismissRequest = onClose,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = space.ml).padding(bottom = space.l),
            verticalArrangement = Arrangement.spacedBy(space.m),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(space.sm)) {
                Icon(painterResource(R.drawable.ic_car_voice), null, Modifier.size(40.dp), tint = colors.active)
                Column {
                    Text("Android Auto", style = fonts.titleLarge)
                    Text(if (projected) "Car connected" else "Try a call before you drive", style = fonts.bodyMedium,
                        color = if (projected) colors.active else colors.inkSecondary)
                }
            }
            Column(
                Modifier.fillMaxWidth().background(colors.surfacePlus, RoundedCornerShape(18.dp)).padding(space.m),
                verticalArrangement = Arrangement.spacedBy(space.s),
            ) {
                Text("DRIVE CALL", color = colors.indigo, style = fonts.labelMedium)
                Text(target?.title ?: "Pimote", style = fonts.titleMedium, maxLines = 2)
                Text(unavailable ?: if (failed) "Couldn’t place the call. Try again." else target?.detail.orEmpty(),
                    color = if (unavailable != null || failed) colors.warning else colors.inkSecondary, style = fonts.bodyMedium)
                if (permission != null) {
                    PimoteButton("Open app permissions", onClick = {
                        onClose()
                        context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")))
                    }, modifier = Modifier.fillMaxWidth())
                } else {
                    PimoteButton(
                        if (projected) "Call through the car" else "Try hands-free mode",
                        enabled = unavailable == null, isLoading = placing, leadingIcon = painterResource(R.drawable.ic_call_outlined),
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {
                            if (target != null) scope.launch {
                                placing = true
                                failed = !viewModel.startDriveCall(target.uri)
                                placing = false
                                if (!failed) onClose()
                            }
                        },
                    )
                }
            }
            Text("In the car, open Pimote Calls and use voice search. Say “resume”, “new in” and a workspace name, or “call Manager”.",
                style = fonts.bodyMedium)
            Text("Ask for a recap, give a coding task, or interrupt to change course. Say “Pimote, hang up” to finish.", style = fonts.bodyMedium)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(space.sm)) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(space.xs)) {
                    Text("Add Pimote Drive to your phone", style = fonts.bodyLarge)
                    Text("While Android Auto is connected, opening this shortcut calls your current session, or Manager if none is selected. Try “Hey Google, open Pimote Drive”.",
                        style = fonts.bodyMedium, color = colors.inkSecondary)
                }
                Switch(checked = shortcut, onCheckedChange = { enabled ->
                    val setting = if (enabled) PackageManager.COMPONENT_ENABLED_STATE_ENABLED else PackageManager.COMPONENT_ENABLED_STATE_DISABLED
                    context.packageManager.setComponentEnabledSetting(context.driveLauncher(), setting, PackageManager.DONT_KILL_APP)
                    shortcut = enabled
                })
            }
        }
    }
}
