package com.pimote.wear

import androidx.compose.ui.test.assertIsDisplayed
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

    @Test fun signedOutLaunchOffersServerSetup() {
        screen.waitUntil(5_000) { screen.onAllNodesWithText("Server").fetchSemanticsNodes().isNotEmpty() }
        screen.onNodeWithText("Server").assertIsDisplayed()
    }
}
