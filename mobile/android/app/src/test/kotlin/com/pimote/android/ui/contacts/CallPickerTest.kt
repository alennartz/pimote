package com.pimote.android.ui.contacts

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import com.pimote.android.call.FakeWsClient
import com.pimote.android.net.TypedResponse
import com.pimote.android.protocol.RotationChangedEvent
import com.pimote.android.protocol.RotationRow
import com.pimote.android.protocol.RotationSnapshot
import com.pimote.android.session.CallDirectory
import com.pimote.android.session.CallRotation
import com.pimote.android.session.SessionMeta
import com.pimote.android.session.WorkspaceMeta
import com.pimote.android.session.callRotation
import com.pimote.android.telephony.PhoneAccountRules
import com.pimote.android.ui.theme.PimoteTheme
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = android.app.Application::class, sdk = [35], qualifiers = "w411dp-h891dp")
class CallPickerTest {
    @get:Rule val compose = createEmptyComposeRule()

    @Test fun `the interpreter is callable without a session list or work queue`() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val calls = mutableListOf<String>()
        try {
            activity.get().setContent {
                PimoteTheme {
                    CallPicker(CallDirectory(voiceSupported = true), CallRotation(failed = true), false, {},
                        callInterpreter = { calls.add("interpreter") }, callQueued = { error("Unexpected session call") },
                        callResult = { error("Unexpected search result") })
                }
            }
            compose.onNodeWithText("Call Voice Interpreter").performClick()
            assertEquals(listOf("interpreter"), calls)
        } finally {
            activity.pause().stop().destroy()
        }
    }

    @Test fun `Calls follows the work queue and search can resume other sessions or start a new call`() {
        val path = "/repos/mobile"
        val directory = CallDirectory(
            profileLoaded = true, workspacesLoaded = true, selectedSessionId = "busy",
            workspaces = listOf(WorkspaceMeta(path, "mobile")),
            openSessions = listOf(
                SessionMeta("busy", path, "mobile", "Audio", false, liveStatus = "working"),
                SessionMeta("later", path, "mobile", "Permissions", false),
                SessionMeta("review", path, "mobile", "Review changes", false),
            ),
        )
        val socket = FakeWsClient()
        val rotation = socket.callRotation()
        val calls = mutableListOf<String>()
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        try {
            activity.get().setContent {
                val state by rotation.collectAsState(CallRotation())
                PimoteTheme {
                    CallPicker(directory, state, false, {}, {}, { calls.add(it.dialUri) }, { calls.add(it.dialUri) })
                }
            }
            compose.runOnIdle {
                socket.respondNext(TypedResponse("1", true, RotationSnapshot(listOf(
                    RotationRow("review", path, "done"),
                    RotationRow("busy", path, "working"),
                    RotationRow("later", path, "waiting", JsonObject(emptyMap())),
                )), null))
            }
            compose.onNodeWithText("Audio").assertDoesNotExist()
            compose.onNodeWithText("Permissions").assertDoesNotExist()
            compose.onNodeWithText("Review changes").performClick()
            compose.runOnIdle { runBlocking { socket.emit(RotationChangedEvent()) } }
            compose.runOnIdle { socket.respondNext(TypedResponse("2", true, RotationSnapshot(emptyList()), null)) }
            compose.onNodeWithText("Review changes").assertDoesNotExist()
            compose.onNodeWithText("You’re caught up", substring = true).assertExists()

            val search = "Search sessions and workspaces"
            compose.onNodeWithText(search).performClick()
            val field = compose.onNodeWithContentDescription(search)
            field.assertIsFocused().performTextReplacement("@mobile")
            compose.onNodeWithText("Workspaces · New session").assertDoesNotExist()
            compose.onNodeWithText("Permissions").performClick()
            compose.onNodeWithText(search).performClick()
            field.performTextReplacement("mobi")
            compose.onNodeWithText("# Workspaces").performClick()
            compose.onNodeWithText("Audio").assertDoesNotExist()
            compose.onNodeWithText("mobile").performClick()
            compose.onNodeWithText("Work queue").assertExists()
            assertEquals(listOf("pimote:session:review", "pimote:session:later", "pimote:${PhoneAccountRules.workspaceHandleId(path)}"), calls)
        } finally {
            activity.pause().stop().destroy()
        }
    }
}
