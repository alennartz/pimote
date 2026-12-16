package com.pimote.wear

import android.speech.RecognizerIntent
import androidx.activity.compose.setContent
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performClick
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.robolectric.Shadows.shadowOf
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w227dp-h227dp-round-watch")
class LaunchTest {
    @get:Rule val screen = createAndroidComposeRule<MainActivity>()

    @Test fun voiceReplyAppearsBeforeParkAndOpensSystemSpeechDirectly() {
        val item = Item(Decision("session", "v1"), "Pimote", "Question", false, "Long reply. ".repeat(200))
        val watch = object : Watch {
            override val state = MutableStateFlow(WatchState(Page.Queue(Summary(1, 0, "Pimote"), item)))
            override fun signIn(host: String, profile: String) = error("Unexpected login")
            override fun signOut() = error("Unexpected sign out")
            override fun retry() = error("Unexpected retry")
            override fun act(key: Decision, action: Action) = error("No speech result yet")
        }
        screen.runOnUiThread { screen.activity.setContent { WatchScreen(watch) } }
        val reply = screen.onNodeWithText("Reply")
        reply.assertIsNotDisplayed()
        screen.onNode(hasScrollToIndexAction()).performSemanticsAction(SemanticsActions.ScrollBy) { it(0f, 100_000f) }
        val park = screen.onNodeWithText("Park").assertIsDisplayed()
        assertTrue(reply.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top < park.fetchSemanticsNode().boundsInRoot.top)
        reply.performClick()
        screen.runOnIdle {
            assertEquals(RecognizerIntent.ACTION_RECOGNIZE_SPEECH, shadowOf(screen.activity).nextStartedActivityForResult.intent.action)
        }
    }

    @Test fun signedOutLaunchOffersServerSetup() {
        screen.waitUntil(5_000) { screen.onAllNodesWithText("Server").fetchSemanticsNodes().isNotEmpty() }
        screen.onNodeWithText("Server").assertIsDisplayed()
    }
}
