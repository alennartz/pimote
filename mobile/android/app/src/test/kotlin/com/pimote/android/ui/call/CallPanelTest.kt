package com.pimote.android.ui.call

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.pimote.android.call.CallEndReason
import com.pimote.android.call.CallState
import com.pimote.android.ui.theme.PimoteTheme
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = android.app.Application::class, sdk = [35])
class CallPanelTest {
    @get:Rule val compose = createEmptyComposeRule()

    @Test fun `call controls reflect mute and transfer to a dismissible end reason`() {
        var state by mutableStateOf<CallState>(CallState.Binding("conversation", awaitingTakeover = true))
        var muted by mutableStateOf(false)
        var closed = false
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        try {
            activity.get().setContent {
                PimoteTheme {
                    CallPanel(state, "Android navigation", "Home", muted, held = false, handsFree = false,
                        systemMuted = false, speaker = null,
                        toggleMute = { muted = !muted }, toggleSpeaker = {},
                        hangUp = { state = CallState.Ended("conversation", CallEndReason.USER_HANGUP) },
                        close = { closed = true }, confirmTakeover = { state = CallState.Active("conversation") })
                }
            }
            compose.onNodeWithText("Home · In a call on another device").assertExists()
            compose.onNodeWithText("Move call here").performClick()
            compose.onNodeWithText("Move call here").assertDoesNotExist()
            compose.onNodeWithText("Speaker").assertDoesNotExist()
            compose.onNodeWithText("Mute").performClick()
            compose.onNodeWithText("Home · Muted").assertExists()
            compose.onNodeWithText("Unmute").performClick()
            compose.onNodeWithText("End").performClick()
            compose.onNodeWithText("Mute").assertDoesNotExist()
            compose.onNodeWithText("Home · Hung up").assertExists()
            compose.onNodeWithText("Close").performClick()
            assertTrue(closed)
        } finally {
            activity.pause().stop().destroy()
        }
    }
}
