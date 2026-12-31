package com.pimote.android.telephony

import com.pimote.android.call.CallController
import com.pimote.android.call.ConversationTarget
import com.pimote.android.conversation.CallDirectory
import com.pimote.android.conversation.DriveDestination
import com.pimote.android.conversation.driveBlocker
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
    val interpreter: Boolean,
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

    suspend fun placeCall(
        account: CallAccount,
        dialUri: String,
        fromCar: Boolean = false,
        fromWeb: Boolean = false,
        allowTakeover: Boolean = false,
        isReady: () -> Boolean = { true },
    ): Boolean {
        val target = when (val dial = PhoneAccountRules.parseDialUri(dialUri)) {
            PhoneAccountRules.ParsedDial.VoiceInterpreter -> ConversationTarget.VoiceInterpreter
            is PhoneAccountRules.ParsedDial.Workspace -> ConversationTarget.NewConversationInWorkspace(dial.workspacePath)
            is PhoneAccountRules.ParsedDial.Conversation -> ConversationTarget.ExistingConversation(dial.conversationId)
            null -> return false
        }
        return admit(account, dialUri, target, account.directory.value.callerName(target), fromCar, handsFree = false, fromWeb = fromWeb,
            allowTakeover = allowTakeover && !fromCar && target is ConversationTarget.ExistingConversation) {
            val latest = account.directory.value
            isReady() && latest.voiceSupported == true && when (target) {
                ConversationTarget.VoiceInterpreter -> true
                is ConversationTarget.NewConversationInWorkspace -> latest.newCallWorkspaces.any { it.workspacePath == target.workspacePath }
                is ConversationTarget.ExistingConversation -> latest.callableConversations.any { it.conversationId == target.conversationId }
            }
        }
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
        target: ConversationTarget,
        name: String,
        fromCar: Boolean,
        handsFree: Boolean,
        fromWeb: Boolean = false,
        allowTakeover: Boolean = false,
        canStart: () -> Boolean,
    ): Boolean {
        currentCoroutineContext().ensureActive()
        if (!canStart()) return false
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
            if (!canStart()) return@dispatch null
            val inCar = fromCar || projected()
            CallPresentation(
                account.serverId, account.directory, name, fromCar = inCar, handsFree = inCar || handsFree,
                interpreter = target == ConversationTarget.VoiceInterpreter, fromWeb = fromWeb,
            )
        }
    }
}

private fun CallDirectory.callerName(target: ConversationTarget): String {
    val label = when (target) {
        ConversationTarget.VoiceInterpreter -> ConversationTarget.VoiceInterpreter.NAME
        is ConversationTarget.NewConversationInWorkspace -> workspaceLabel(target.workspacePath)
        is ConversationTarget.ExistingConversation -> {
            val conversation = openConversations.firstOrNull { it.conversationId == target.conversationId } ?: return "Pimote"
            conversation.name?.takeIf(String::isNotBlank) ?: workspaceLabel(conversation.workspacePath)
        }
    }
    return PhoneAccountRules.sanitize(label) ?: "Pimote"
}
