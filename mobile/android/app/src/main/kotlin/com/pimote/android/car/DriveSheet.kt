package com.pimote.android.car

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.car.app.connection.CarConnection
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import com.pimote.android.ui.components.InsetRow
import com.pimote.android.ui.components.PimoteButton
import com.pimote.android.ui.setup.MenuGroup
import com.pimote.android.ui.setup.SettingRow
import com.pimote.android.ui.setup.Hint
import com.pimote.android.ui.setup.ChoiceBar
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.pimote.android.R
import com.pimote.android.call.CallState
import com.pimote.android.call.ConversationTarget
import com.pimote.android.net.WsState
import com.pimote.android.conversation.CallDirectory
import com.pimote.android.conversation.DriveDestination
import com.pimote.android.conversation.driveBlocker
import com.pimote.android.conversation.driveWorkQueue
import com.pimote.android.conversation.driveWorkspaces
import com.pimote.android.conversation.driveConversations
import com.pimote.android.app.AppContainer
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pimote.android.ui.theme.PimoteTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch

internal fun Context.driveLauncher() = ComponentName(this, "$packageName.car.DriveLauncher")

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun DriveSheet(container: AppContainer, onClose: () -> Unit) {
    val context = LocalContext.current
    val selected = container.settings.current.collectAsState().value
    val grants by container.access.signedIn.collectAsState()
    val directory by remember(container) { container.directory(container.settings.current) }
        .collectAsStateWithLifecycle(initialValue = null)
    val account = directory?.takeIf {
        it.config == selected && it.config.hasRequiredGrant(grants)
    }
    val book = key(account) { account?.repository?.directory?.collectAsState()?.value ?: CallDirectory() }
    val connection by container.carConnection.collectAsState()
    val ws = key(account) { account?.ws?.state?.collectAsState()?.value ?: WsState.Connecting }
    val call by container.callController.state.collectAsState()
    val settingsLoaded by container.settings.loaded.collectAsState()
    var shortcut by remember(context) {
        mutableStateOf(context.packageManager.getComponentEnabledSetting(context.driveLauncher()) == PackageManager.COMPONENT_ENABLED_STATE_ENABLED)
    }
    var permission by remember(context) { mutableStateOf(context.missingCallPermission()) }
    var pendingCall by remember { mutableStateOf<Job?>(null) }
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(context, lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) permission = context.missingCallPermission()
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    val dismiss = {
        pendingCall?.cancel()
        pendingCall = null
        onClose()
    }
    ModalBottomSheet(
        onDismissRequest = dismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = PimoteTheme.colors.sunken,
        contentColor = PimoteTheme.colors.ink,
    ) {
        DrivePicker(
            status = DriveStatus(selected?.id, settingsLoaded, ws, book, connection, call, permission,
                label = selected?.label, signInRequired = selected?.oauth == true && grants[selected.id] == false),
            shortcut = shortcut,
            changeShortcut = { enabled ->
                val setting = if (enabled) PackageManager.COMPONENT_ENABLED_STATE_ENABLED else PackageManager.COMPONENT_ENABLED_STATE_DISABLED
                context.packageManager.setComponentEnabledSetting(context.driveLauncher(), setting, PackageManager.DONT_KILL_APP)
                shortcut = enabled
            },
            openPermissions = {
                dismiss()
                context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")))
            },
            refresh = { account?.repository?.refresh() },
            placeCall = { selection ->
                account != null && account.config.id == selection.account &&
                    container.dialer.placeDriveCall(account.calls, selection.destination) {
                        container.settings.current.value == account.config &&
                            account.config.hasRequiredGrant(container.access.signedIn.value) &&
                            account.ws.state.value == WsState.Connected && context.missingCallPermission() == null
                    }
            },
            trackCall = { pendingCall = it },
            close = dismiss,
        )
    }
}

internal data class DriveSelection(val account: String, val destination: DriveDestination)

internal data class DriveStatus(
    val account: String?,
    val settingsLoaded: Boolean,
    val ws: WsState,
    val book: CallDirectory,
    val projection: Int?,
    val call: CallState = CallState.Idle,
    val permission: String? = null,
    val label: String? = null,
    val signInRequired: Boolean = false,
) {
    val voiceBlocker get() = when {
        !settingsLoaded -> "Loading Pimote…"
        account == null -> "Choose a server in Pimote before you can call."
        signInRequired -> "Sign in to Pimote before you can call."
        ws is WsState.Failed -> "Couldn’t reach Pimote. Reconnecting automatically."
        ws is WsState.Reconnecting -> "Reconnecting to Pimote…"
        ws == WsState.Disconnected -> "Disconnected from Pimote. Check your server settings."
        ws == WsState.Connecting -> "Connecting to Pimote…"
        book.voiceSupported == false -> "Voice calls aren’t enabled on this server."
        book.voiceSupported == null -> "Checking voice support…"
        else -> null
    }

    fun callBlocker(selection: DriveSelection): String? = when {
        account != selection.account -> "Your Pimote profile changed. Choose a destination again."
        voiceBlocker != null -> voiceBlocker
        call !is CallState.Idle && call !is CallState.Ended -> "Already on a call."
        permission != null -> "Allow $permission access to call."
        else -> book.driveBlocker(selection.destination)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun DrivePicker(
    status: DriveStatus,
    shortcut: Boolean,
    changeShortcut: (Boolean) -> Unit,
    openPermissions: () -> Unit,
    refresh: suspend () -> Unit,
    placeCall: suspend (DriveSelection) -> Boolean,
    trackCall: (Job?) -> Unit,
    close: () -> Unit,
) {
    val colors = PimoteTheme.colors
    val fonts = PimoteTheme.typography
    val space = PimoteTheme.spacing
    val scope = rememberCoroutineScope()
    var selection by remember { mutableStateOf<DriveSelection?>(null) }
    val canChooseWorkspace = status.book.canStartNewCall || status.book.managerToOpen != null
    var newConversation by remember(canChooseWorkspace) { mutableStateOf(false) }
    var placing by remember { mutableStateOf(false) }
    var callFailed by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    val review = selection
    val account = status.account
    val book = status.book
    val options = remember(book, newConversation) { if (newConversation) book.driveWorkspaces() else book.driveConversations() }
    val duplicateNames = remember(options) { options.groupingBy { it.destination.title }.eachCount() }
    val projection = when (status.projection) {
        CarConnection.CONNECTION_TYPE_PROJECTION -> "Android Auto connected"
        CarConnection.CONNECTION_TYPE_NOT_CONNECTED -> "Android Auto not connected. You can call from this phone."
        else -> "Android Auto connection unavailable. You can call from this phone."
    }
    val retry = {
        refreshing = true
        scope.launch {
            try {
                refresh()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // The workspace listing stays unavailable until a refresh succeeds.
            } finally {
                refreshing = false
            }
        }
        Unit
    }

    fun dial(destination: DriveSelection) {
        if (placing || status.callBlocker(destination) != null) return
        selection = destination
        placing = true
        callFailed = false
        val attempt = scope.launch(start = CoroutineStart.LAZY) {
            try {
                if (placeCall(destination)) {
                    trackCall(null)
                    close()
                } else {
                    callFailed = true
                }
            } finally {
                trackCall(null)
                placing = false
            }
        }
        trackCall(attempt)
        attempt.start()
    }

    key(review != null) {
        LazyColumn(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp),
            contentPadding = PaddingValues(bottom = space.l),
            verticalArrangement = Arrangement.Top,
        ) {
            item {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(space.sm)) {
                    Icon(painterResource(R.drawable.lu_car), null, Modifier.size(24.dp), tint = colors.accent)
                    Column {
                        Text(status.label?.let { "Drive · $it" } ?: "Drive", style = fonts.titleMedium)
                        Hint(projection)
                    }
                }
                Spacer(Modifier.height(20.dp))
            }
            if (review != null) {
                item {
                    val destination = review.destination
                    val blocker = status.callBlocker(review)
                    Column(verticalArrangement = Arrangement.spacedBy(space.s)) {
                        if (destination == driveWorkQueue) {
                            Text("Manage your work queue by voice", style = fonts.labelMedium)
                        } else {
                            Text(if (destination.conversationId == null && destination.workspacePath != book.managerRoot) "Start a new conversation in" else "Resume conversation", style = fonts.labelMedium)
                        }
                        Text(destination.title, style = fonts.titleMedium)
                        destination.workspacePath?.let { Text(it, style = fonts.bodyMedium, color = colors.inkSecondary) }
                        destination.conversationId?.let { Text("Conversation ID: $it", style = fonts.bodyMedium, color = colors.inkSecondary) }
                        Text("Voice requests can edit files or interrupt running work.", style = fonts.bodyMedium)
                        if (placing) {
                            Text("Starting call…", style = fonts.bodyMedium)
                            TextButton(onClick = close) { Text("Cancel call") }
                        } else if (blocker != null || callFailed) {
                            Text(blocker ?: "Couldn’t call ${destination.title}. Try again.", style = fonts.bodyMedium, color = colors.warning)
                        }
                        if (status.permission != null) TextButton(onClick = openPermissions) { Text("Open app permissions") }
                        Button(
                            modifier = Modifier.fillMaxWidth(),
                            enabled = blocker == null && !placing,
                            shape = RoundedCornerShape(10.dp),
                            onClick = { dial(review) },
                        ) { Text(destination.callActionLabel(options)) }
                        TextButton(enabled = !placing, onClick = { selection = null; callFailed = false }) {
                            Text("Choose another destination")
                        }
                    }
                }
            } else {
                if (account != null && status.voiceBlocker == null) item {
                    val choice = DriveSelection(account, driveWorkQueue)
                    val blocker = status.callBlocker(choice)
                    PimoteButton(ConversationTarget.WorkQueue.ACTION, { dial(choice) }, Modifier.fillMaxWidth(),
                        enabled = blocker == null, leadingIcon = painterResource(R.drawable.lu_phone_call))
                    if (blocker != null) Hint(blocker)
                    if (status.permission != null) TextButton(onClick = openPermissions) { Text("Open app permissions") }
                    Spacer(Modifier.height(20.dp))
                }
                item { Text("Choose a destination", Modifier.padding(bottom = 8.dp), style = fonts.bodyMedium) }
                val blocker = status.voiceBlocker ?: "Loading open conversations…".takeUnless { book.profileLoaded }
                if (blocker != null || account == null) {
                    item { Text(blocker.orEmpty(), style = fonts.bodyMedium, color = colors.inkSecondary) }
                } else {
                    if (canChooseWorkspace) item {
                        ChoiceBar("Open conversations", "New conversation", newConversation) { newConversation = it }
                        Spacer(Modifier.height(14.dp))
                    }
                    when {
                        newConversation && (book.workspaceLoadFailed || refreshing) -> item {
                            Text(if (refreshing) "Loading workspaces…" else "Couldn’t load workspaces.", style = fonts.bodyMedium)
                            TextButton(enabled = !refreshing, onClick = retry) { Text("Retry") }
                        }
                        newConversation && !book.workspacesLoaded -> item { Text("Loading workspaces…", style = fonts.bodyMedium) }
                        options.isEmpty() -> item {
                            val message = when {
                                newConversation -> "No workspaces available."
                                !canChooseWorkspace -> "No open conversations support voice calls."
                                else -> "No open conversations. Choose New conversation to call a workspace."
                            }
                            Text(message, style = fonts.bodyMedium)
                        }
                        else -> itemsIndexed(options, key = { _, item -> item.destination.dialUri }) { index, option ->
                            val destination = option.destination
                            val duplicate = duplicateNames.getValue(destination.title) > 1
                            val detail = buildList {
                                destination.workspacePath?.let { add(it) }
                                if (duplicate && destination.conversationId != null) add("Conversation ID: ${destination.conversationId}")
                                option.blocker?.let { add(it) }
                            }.joinToString("\n")
                            InsetRow(index, options.size) {
                                SettingRow(destination.title, if (newConversation) R.drawable.lu_folder else R.drawable.lu_message_square,
                                    detail, Modifier.clickable(enabled = option.blocker == null, role = Role.Button) {
                                        selection = DriveSelection(account, destination)
                                    }, enabled = option.blocker == null) {
                                    Icon(painterResource(R.drawable.lu_chevron_right), null, Modifier.size(16.dp), tint = colors.inkSecondary)
                                }
                            }
                        }
                    }
                }
                item {
                    Spacer(Modifier.height(20.dp))
                    MenuGroup {
                        SettingRow("Pimote Drive shortcut", R.drawable.lu_car, "Open Drive from your launcher without starting a call.",
                            Modifier.toggleable(value = shortcut, role = Role.Switch, onValueChange = changeShortcut)) {
                            Hint(if (shortcut) "On" else "Off")
                        }
                    }
                }
            }
        }
    }
}
