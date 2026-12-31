package com.pimote.android.telephony

import com.pimote.android.call.CallController
import com.pimote.android.call.SessionTarget
import com.pimote.android.session.CallDirectory
import com.pimote.android.session.DriveDestination
import com.pimote.android.session.driveBlocker
import com.pimote.android.session.isCallWorkspace
import com.pimote.android.util.L
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

internal class CallAccount(
    val serverId: String,
    val directory: StateFlow<CallDirectory>,
    val pin: (allowTakeover: Boolean) -> PinnedController?,
)

internal class PinnedController(val controller: CallController, val release: suspend () -> Unit)

internal data class CallPresentation(
    val serverId: String,
    val directory: StateFlow<CallDirectory>,
    val displayName: String,
    val fromCar: Boolean,
    val handsFree: Boolean,
    val queue: Boolean,
    val fromWeb: Boolean,
    val id: String = UUID.randomUUID().toString(),
) {
    val launchScreenFromService get() = !fromCar && !fromWeb
}

internal class CallDialer(
    private val scope: CoroutineScope,
    private val telecom: TelecomFacade,
    private val projected: () -> Boolean,
    private val startForeground: () -> Unit,
) {
    private class Admission(val account: CallAccount, val pin: PinnedController, val connection: PimoteConnection)
    @Volatile private var current: Admission? = null
    val currentCall: CallPresentation? get() = current?.connection?.presentation
    val serverId: String? get() = current?.account?.serverId

    fun control(serverId: String, callId: String, action: CallController.() -> Unit): Boolean {
        val admission = current ?: return false
        if (admission.account.serverId != serverId || admission.connection.presentation?.id != callId) return false
        admission.pin.controller.action()
        return true
    }

    fun confirmTakeover(serverId: String, callId: String) {
        if (projected()) return
        control(serverId, callId) { confirmTakeover() }
    }

    suspend fun placeCall(
        account: CallAccount,
        dialUri: String,
        fromCar: Boolean = false,
        fromWeb: Boolean = false,
        allowTakeover: Boolean = false,
        isReady: () -> Boolean = { true },
    ): Boolean {
        val target = when (val dial = PhoneAccountRules.parseDialUri(dialUri)) {
            PhoneAccountRules.ParsedDial.WorkQueue -> SessionTarget.WorkQueue
            is PhoneAccountRules.ParsedDial.Workspace -> SessionTarget.NewSessionInWorkspace(dial.workspacePath)
            is PhoneAccountRules.ParsedDial.Session -> SessionTarget.ExistingSession(dial.sessionId)
            null -> return false
        }
        val snapshot = account.directory.value
        if (snapshot.voiceSupported != true) return false
        return admit(account, dialUri, target, snapshot.callerName(target), fromCar, handsFree = false, fromWeb = fromWeb,
            allowTakeover = allowTakeover && !fromCar && target !is SessionTarget.NewSessionInWorkspace, canStart = isReady)
    }

    suspend fun placeDriveCall(account: CallAccount, destination: DriveDestination, isReady: () -> Boolean): Boolean {
        val name = PhoneAccountRules.sanitize(destination.title) ?: return false
        return admit(
            account, destination.dialUri, destination.target, name, fromCar = false, handsFree = true,
            canStart = { isReady() && account.directory.value.driveBlocker(destination) == null },
        )
    }

    @Synchronized
    private fun reserve(account: CallAccount, allowTakeover: Boolean): Admission? {
        if (current != null) return null
        val pin = account.pin(allowTakeover) ?: return null
        return Admission(account, pin, PimoteConnection(pin.controller, scope)).also { current = it }
    }

    /** Only the wait for admission belongs to the caller. Telecom owns the call until disconnect. */
    private suspend fun admit(
        account: CallAccount,
        dialUri: String,
        target: SessionTarget,
        name: String,
        fromCar: Boolean,
        handsFree: Boolean,
        fromWeb: Boolean = false,
        allowTakeover: Boolean = false,
        canStart: () -> Boolean,
    ): Boolean {
        currentCoroutineContext().ensureActive()
        fun ready() = canStart() && account.directory.value.canCall(target)
        if (!ready()) return false
        val admission = reserve(account, allowTakeover) ?: return false
        val connection = admission.connection
        scope.launch {
            try {
                coroutineScope {
                    if (!connection.closed) telecom.addCall(dialUri, name, connection)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                L.w("Tel", "Telecom call failed", e)
            }
        }.invokeOnCompletion {
            connection.disconnectedByTelecom()
            scope.launch(start = CoroutineStart.UNDISPATCHED) {
                try {
                    admission.pin.release()
                } finally {
                    current = null
                }
            }
        }

        return connection.dispatch(target, startForeground) {
            if (!ready()) return@dispatch null
            val inCar = fromCar || projected()
            CallPresentation(
                account.serverId, account.directory, name, fromCar = inCar, handsFree = inCar || handsFree,
                queue = target == SessionTarget.WorkQueue, fromWeb = fromWeb,
            )
        }
    }
}

private fun CallDirectory.canCall(target: SessionTarget): Boolean = voiceSupported == true && when (target) {
    SessionTarget.WorkQueue -> true
    is SessionTarget.ExistingSession -> profileLoaded && openSessions.any {
        it.sessionId == target.sessionId && !it.archived && isCallSession(it.sessionId, it.workspacePath)
    }
    is SessionTarget.NewSessionInWorkspace -> workspacesLoaded && !workspaceLoadFailed &&
        target.workspacePath.isCallWorkspace() &&
        (target.workspacePath == managerRoot || workspaces.any { it.workspacePath == target.workspacePath })
}

private fun CallDirectory.callerName(target: SessionTarget): String {
    val label = when (target) {
        SessionTarget.WorkQueue -> SessionTarget.WorkQueue.NAME
        is SessionTarget.NewSessionInWorkspace -> workspaceLabel(target.workspacePath)
        is SessionTarget.ExistingSession -> {
            val session = openSessions.firstOrNull { it.sessionId == target.sessionId } ?: return "Pimote"
            session.name?.takeIf(String::isNotBlank) ?: workspaceLabel(session.workspacePath)
        }
    }
    return PhoneAccountRules.sanitize(label) ?: "Pimote"
}
