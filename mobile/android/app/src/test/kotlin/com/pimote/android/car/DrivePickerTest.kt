package com.pimote.android.car

import android.Manifest
import android.app.Application
import android.content.Intent
import android.content.pm.PackageManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.car.app.connection.CarConnection
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.pimote.android.app.DriveActivity
import com.pimote.android.app.PimoteApp
import com.pimote.android.call.CallState
import com.pimote.android.call.ConversationTarget
import com.pimote.android.net.WsState
import com.pimote.android.conversation.CallDirectory
import com.pimote.android.conversation.WorkspaceMeta
import com.pimote.android.conversation.ConversationMeta
import com.pimote.android.ui.theme.PimoteTheme
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.awaitCancellation
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35], qualifiers = "w411dp-h891dp")
class DrivePickerTest {
    @get:Rule val compose = createEmptyComposeRule()

    private var activity: ActivityController<out ComponentActivity>? = null
    private val current = ConversationMeta("current", "/repos/api", "api", "Current work", false)
    private val resume = ConversationMeta("review", "/work/api", "api", "Review login", false)
    private val ready = CallDirectory(
        workspaces = listOf(WorkspaceMeta("/repos/api", "api"), WorkspaceMeta("/work/api", "api")),
        openConversations = listOf(current, resume), selectedConversationId = current.conversationId, managerRoot = "/manager",
        profileLoaded = true, voiceSupported = true, workspacesLoaded = true,
    )
    private var status by mutableStateOf(DriveStatus("driver", true, WsState.Connected, ready, null))
    private val placed = mutableListOf<DriveSelection>()
    private var pendingCall: Job? = null

    @After
    fun closeActivity() {
        activity?.pause()?.stop()?.destroy()
    }

    private fun openPicker() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        activity = controller
        controller.get().setContent {
            PimoteTheme {
                DrivePicker(
                    status = status, shortcut = false, changeShortcut = {}, openPermissions = {}, refresh = {},
                    placeCall = { placed.add(it) },
                    trackCall = { pendingCall = it },
                    close = { pendingCall?.cancel() },

                )
            }
        }
    }

    private fun assertNoDirectCallAction() {
        compose.onAllNodes(hasText("Call ", substring = true) and hasClickAction() and
            !hasText("Call Voice Interpreter")).assertCountEquals(0)
        assertTrue(placed.isEmpty())
    }

    @Test
    fun `Drive can call the interpreter before conversations load without picking a workspace`() {
        status = status.copy(book = CallDirectory(voiceSupported = true), permission = "Microphone")
        openPicker()
        compose.onNodeWithText("Call Voice Interpreter").assertIsNotEnabled()
        compose.runOnIdle { status = status.copy(permission = null) }
        compose.onNodeWithText("Call Voice Interpreter").performClick()
        assertEquals(ConversationTarget.VoiceInterpreter, placed.single().destination.target)
    }

    @Test
    fun `opening Drive and connecting a car never call the current conversation or Manager`() {
        openPicker()
        compose.onNodeWithText("Android Auto connection unavailable", substring = true).assertExists()
        assertNoDirectCallAction()
        compose.runOnIdle { status = status.copy(projection = CarConnection.CONNECTION_TYPE_PROJECTION) }
        compose.onNodeWithText("Android Auto connected").assertExists()
        assertNoDirectCallAction()

        compose.onNodeWithText("Review login").performClick()
        compose.onNodeWithText("Resume conversation").assertExists()
        compose.onNodeWithText("/work/api").assertExists()
        compose.onNodeWithText("Voice requests can edit files or interrupt running work.").assertExists()
        assertTrue(placed.isEmpty())

        compose.runOnIdle { status = status.copy(projection = CarConnection.CONNECTION_TYPE_NOT_CONNECTED) }
        compose.onNodeWithText("Call Review login").performClick()
        assertEquals(ConversationTarget.ExistingConversation(resume.conversationId), placed.single().destination.target)
    }

    @Test
    fun `a new call uses the exact chosen workspace even when two workspaces have the same name`() {
        openPicker()
        compose.onNodeWithText("New conversation").performClick()
        assertNoDirectCallAction()
        compose.onNode(hasText("api") and hasText("/work/api") and hasClickAction()).performClick()
        compose.onNodeWithText("Start a new conversation in").assertExists()
        compose.onNodeWithText("/work/api").assertExists()
        assertTrue(placed.isEmpty())
        compose.onNodeWithText("Call api at /work/api").performClick()
        assertEquals(ConversationTarget.NewConversationInWorkspace("/work/api"), placed.single().destination.target)
    }

    @Test
    fun `dismissing while Telecom admission is pending cancels the selected call`() {
        val started = CompletableDeferred<Unit>()
        val cancelled = AtomicBoolean(false)
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        activity = controller
        controller.get().setContent {
            PimoteTheme {
                DrivePicker(
                    status = status, shortcut = false, changeShortcut = {}, openPermissions = {}, refresh = {},
                    placeCall = {
                        started.complete(Unit)
                        try {
                            awaitCancellation()
                        } catch (error: CancellationException) {
                            cancelled.set(true)
                            throw error
                        }
                    },
                    trackCall = { pendingCall = it },
                    close = { pendingCall?.cancel() },
                )
            }
        }
        compose.onNodeWithText("Review login").performClick()
        compose.onNodeWithText("Call Review login").performClick()
        compose.waitUntil(2_000) { started.isCompleted }
        compose.onNodeWithText("Cancel call").performClick()
        compose.waitUntil(2_000) { cancelled.get() }
        assertTrue(placed.isEmpty())
    }

    @Test
    fun `a permission change updates the named call without reopening Drive`() {
        status = status.copy(permission = "Microphone")
        openPicker()
        compose.onNodeWithText("Review login").performClick()
        compose.onNodeWithText("Call Review login").assertIsNotEnabled()
        compose.runOnIdle { status = status.copy(permission = null) }
        compose.onNodeWithText("Call Review login").assertExists()
        compose.onNodeWithText("Call Review login").performClick()
        assertEquals(resume.conversationId, placed.single().destination.conversationId)
    }

    @Test
    fun `switching phone profiles blocks an open review even for identical destinations`() {
        openPicker()
        compose.onNodeWithText("Review login").performClick()
        compose.runOnIdle { status = status.copy(account = "other") }
        compose.onNodeWithText("Call Review login").assertIsNotEnabled()
        compose.onNodeWithText("Choose another destination").performClick()
        compose.onNodeWithText("Review login").performClick()
        compose.onNodeWithText("Call Review login").performClick()
        assertEquals("other", placed.single().account)
    }

    @Test
    fun `a disappearing destination disables its named call instead of choosing the current conversation`() {
        openPicker()
        compose.onNodeWithText("Review login").performClick()
        compose.runOnIdle { status = status.copy(book = ready.copy(openConversations = listOf(current))) }
        compose.onNodeWithText("This conversation is no longer available.").assertExists()
        compose.onNodeWithText("Call Review login").assertIsNotEnabled()
        compose.onNodeWithText("Choose another destination").performClick()
        compose.onNodeWithText("Current work").assertExists()
        assertNoDirectCallAction()
    }

    @Test
    fun `loading failed and empty directories never offer a fallback call`() {
        status = status.copy(book = CallDirectory(), ws = WsState.Connecting)
        openPicker()
        compose.onNodeWithText("Connecting to Pimote…").assertExists()
        assertNoDirectCallAction()

        compose.runOnIdle { status = status.copy(ws = WsState.Failed("offline")) }
        compose.onNodeWithText("Couldn’t reach Pimote", substring = true).assertExists()
        assertNoDirectCallAction()

        compose.runOnIdle {
            status = status.copy(ws = WsState.Connected, book = ready.copy(openConversations = emptyList(), workspacesLoaded = false))
        }
        compose.onNodeWithText("No open conversations", substring = true).assertExists()
        compose.onNodeWithText("New conversation").performClick()
        compose.onNodeWithText("Loading workspaces…").assertExists()
        assertNoDirectCallAction()

        compose.runOnIdle { status = status.copy(book = ready.copy(workspaceLoadFailed = true)) }
        compose.onNodeWithText("Couldn’t load workspaces.").assertExists()
        compose.onNodeWithText("/work/api").assertDoesNotExist()
        assertNoDirectCallAction()

        compose.runOnIdle { status = status.copy(book = ready.copy(workspaces = emptyList(), managerRoot = null)) }
        compose.onNodeWithText("No workspaces available.").assertExists()
        assertNoDirectCallAction()
    }

    @Test
    @Config(application = PimoteApp::class)
    fun `the packaged Drive launcher opens the picker without calling`() {
        val app = RuntimeEnvironment.getApplication() as PimoteApp
        shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO, Manifest.permission.BLUETOOTH_CONNECT, Manifest.permission.POST_NOTIFICATIONS)
        val alias = app.driveLauncher()
        val manager = app.packageManager
        manager.setComponentEnabledSetting(alias, PackageManager.COMPONENT_ENABLED_STATE_ENABLED, PackageManager.DONT_KILL_APP)
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setComponent(alias)
        val launcher = checkNotNull(manager.resolveActivity(intent, 0)).activityInfo
        assertEquals(DriveActivity::class.java.name, launcher.targetActivity)

        activity = Robolectric.buildActivity(DriveActivity::class.java, intent).setup()
        compose.onNodeWithText("Choose a destination").assertExists()
        assertNoDirectCallAction()
        assertEquals(CallState.Idle, app.container.callController.state.value)
    }
}
