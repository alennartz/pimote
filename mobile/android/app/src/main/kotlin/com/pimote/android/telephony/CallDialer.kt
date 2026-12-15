package com.pimote.android.telephony

import com.pimote.android.call.CallController
import com.pimote.android.call.CallState
import com.pimote.android.call.SessionTarget
import com.pimote.android.session.CallDirectory
import com.pimote.android.session.DriveDestination
import com.pimote.android.session.driveBlocker
import com.pimote.android.util.L
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

internal data class CallPresentation(
    val displayName: String,
    val fromCar: Boolean,
    val handsFree: Boolean,
    val id: String = UUID.randomUUID().toString(),
)

internal class CallDialer(
    private val scope: CoroutineScope,
    private val controller: CallController,
    private val directory: StateFlow<CallDirectory>,
    private val telecom: TelecomFacade,
    private val projected: () -> Boolean,
    private val startForeground: () -> Unit,
) {
    private val current = AtomicReference<PimoteConnection?>(null)
    val currentCall: CallPresentation? get() = current.get()?.presentation

    suspend fun placeCall(dialUri: String, fromCar: Boolean = false): Boolean {
        val target = when (val dial = PhoneAccountRules.parseDialUri(dialUri)) {
            is PhoneAccountRules.ParsedDial.Workspace -> SessionTarget.NewSessionInWorkspace(dial.workspacePath)
            is PhoneAccountRules.ParsedDial.Session -> SessionTarget.ExistingSession(dial.sessionId)
            null -> return false
        }
        val snapshot = directory.value
        if (snapshot.voiceSupported == false) return false
        return admit(dialUri, target, snapshot.callerName(target), fromCar = fromCar, handsFree = false)
    }

    suspend fun placeDriveCall(destination: DriveDestination, isReady: () -> Boolean): Boolean {
        val name = PhoneAccountRules.sanitize(destination.title) ?: return false
        return admit(
            destination.dialUri, destination.target, name, fromCar = false, handsFree = true,
            canStart = { isReady() && directory.value.driveBlocker(destination) == null },
        )
    }

    /** Only the wait for admission belongs to the caller. Telecom owns the call until disconnect. */
    private suspend fun admit(
        dialUri: String,
        target: SessionTarget,
        name: String,
        fromCar: Boolean,
        handsFree: Boolean,
        canStart: () -> Boolean = { true },
    ): Boolean {
        currentCoroutineContext().ensureActive()
        val state = controller.state.value
        if ((state !is CallState.Idle && state !is CallState.Ended) || !canStart()) return false
        val connection = PimoteConnection(controller, scope)
        if (!current.compareAndSet(null, connection)) return false

        scope.launch {
            try {
                // Give Telecom its own job: a failed child transaction must unwind admission
                // and disconnect the call, not escape the process-wide supervisor.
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
            current.compareAndSet(connection, null)
        }

        return connection.dispatch(target, startForeground) {
            if (!canStart()) return@dispatch null
            val inCar = fromCar || projected()
            CallPresentation(name, fromCar = inCar, handsFree = inCar || handsFree)
        }
    }
}

private fun CallDirectory.callerName(target: SessionTarget): String {
    val label = when (target) {
        is SessionTarget.NewSessionInWorkspace -> workspaceLabel(target.workspacePath)
        is SessionTarget.ExistingSession -> {
            val session = openSessions.firstOrNull { it.sessionId == target.sessionId } ?: return "Pimote"
            session.name?.takeIf(String::isNotBlank) ?: workspaceLabel(session.workspacePath)
        }
    }
    return PhoneAccountRules.sanitize(label) ?: "Pimote"
}
