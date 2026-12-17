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
import androidx.compose.ui.test.onNodeWithContentDescription
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w227dp-h227dp-round-watch")
class LaunchTest {
    @get:Rule val screen = createAndroidComposeRule<MainActivity>()

    private fun show(item: Item, onAction: (Action) -> Unit = { error("Unexpected action") }) {
        val watch = object : Watch {
            val summary = if (item.done) Summary(0, 1, item.workspace) else Summary(1, 0, item.workspace)
            override val state = MutableStateFlow(WatchState(Page.Queue(summary, item)))
            override fun signIn() = error("Unexpected login")
            override fun signOut() = error("Unexpected sign out")
            override fun retry() = error("Unexpected retry")
            override fun act(key: Decision, action: Action) = onAction(action)
        }
        screen.runOnUiThread { screen.activity.setContent { WatchScreen(watch) } }
    }

    private fun scrollToEnd() {
        screen.onNode(hasScrollToIndexAction()).performSemanticsAction(SemanticsActions.ScrollBy) { it(0f, 100_000f) }
    }

    @Config(sdk = [35], qualifiers = "w192dp-h192dp-round-watch")
    @Test fun waitingSessionOffersDetailsAndConfirmedArchiveInMoreActions() {
        val actions = mutableListOf<Action>()
        show(Item(Decision("session", "v1"), "Pimote", "Question", false, "How about this?", canArchive = true,
            details = SessionDetails(gitBranch = "wear-os", costUsd = 12.34, contextPercent = 74.0, contextWindow = 200000)),
            onAction = { actions.add(it) })
        scrollToEnd()
        screen.onNodeWithText("Archive", substring = true).assertDoesNotExist()
        screen.onNodeWithContentDescription("More actions").performClick()
        screen.onNodeWithText("Session details").performClick()
        screen.onNodeWithText("Pimote").assertIsDisplayed()
        screen.onNodeWithText("wear-os").assertIsDisplayed()
        screen.onNodeWithText("$12.34").assertIsDisplayed()
        scrollToEnd()
        screen.onNodeWithText("74%", substring = true).assertIsDisplayed()
        screen.onNodeWithText("Back").performClick()
        scrollToEnd()
        screen.onNodeWithText("Archive session").performClick()
        assertTrue(actions.isEmpty())
        scrollToEnd()
        screen.onNodeWithText("Archive").performClick()
        screen.runOnIdle { assertEquals(listOf(Action.Archive), actions) }
    }

    @Test fun doneSessionPairsParkAndArchiveBelowVoiceReply() {
        show(Item(Decision("session", "v1"), "Pimote", "Question", true, "Long reply. ".repeat(200), canArchive = true))
        val reply = screen.onNodeWithText("Reply")
        reply.assertIsNotDisplayed()
        scrollToEnd()
        val archive = screen.onNodeWithText("Archive").assertIsDisplayed()
        val park = screen.onNodeWithText("Park").assertIsDisplayed()
        assertTrue(reply.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top < park.fetchSemanticsNode().boundsInRoot.top)
        assertTrue(park.fetchSemanticsNode().boundsInRoot.right <= archive.fetchSemanticsNode().boundsInRoot.left)
        reply.performClick()
        screen.runOnIdle {
            assertEquals(RecognizerIntent.ACTION_RECOGNIZE_SPEECH, shadowOf(screen.activity).nextStartedActivityForResult.intent.action)
        }
    }

    @Test fun unpairedLaunchOffersPhoneSetupWithoutWatchEntry() {
        screen.waitUntil(5_000) { screen.onAllNodesWithText("Retry").fetchSemanticsNodes().isNotEmpty() }
        screen.onNodeWithText("on your phone", substring = true).assertIsDisplayed()
        screen.onNodeWithText("Server").assertDoesNotExist()
    }
}
