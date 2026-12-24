package com.pimote.wear

import androidx.activity.compose.setContent
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.wear.compose.material3.AppScaffold
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w192dp-h192dp-round-watch")
class WatchMessageTest {
    @get:Rule val screen = createAndroidComposeRule<MainActivity>()

    private fun show(text: String) {
        screen.runOnUiThread {
            screen.activity.setContent {
                WatchTheme {
                    AppScaffold { WatchList(content = rememberMessage(text.trimIndent())) }
                }
            }
        }
    }

    @Test fun checklistAndLinksReadAsProse() {
        show("""
            ## Release
            - [x] **Fix** `login`
            - [ ] Test on [watch](https://example.org)

            > Ship *today*.
        """)
        screen.onNodeWithText("Release").assertIsDisplayed()
        screen.onNodeWithText("Fix login", substring = true).assertIsDisplayed()
        screen.onNodeWithText("Test on watch", substring = true).assertIsDisplayed()
        screen.onNodeWithText("Ship today.").assertIsDisplayed()
        screen.onNodeWithText("https:", substring = true).assertDoesNotExist()
    }

    @Test fun tablesAssociateValuesWithHeadersOnEachRow() {
        show("""
            | Build | Time |
            | --- | ---: |
            | Debug | **12s** |
            | Release | 32s |
        """)
        screen.onNode(hasText("Build", substring = true) and hasText("Debug", substring = true) and hasText("12s", substring = true)).assertIsDisplayed()
        screen.onNode(hasText("Time", substring = true) and hasText("32s", substring = true)).assertIsDisplayed()
        screen.onNodeWithText("|", substring = true).assertDoesNotExist()
    }

    @Test fun diffCanBeExpandedAndCollapsedWithoutInterpretingItsMarkdown() {
        show("""
            ```diff
            @@ -1 +1 @@
            -old
            +**new**
            +next
            ```
        """)
        screen.onNodeWithText("**new**", substring = true).assertDoesNotExist()
        screen.onNodeWithText("Show diff").performClick()
        screen.onNodeWithText("+**new**", substring = true).assertIsDisplayed()
        screen.onNodeWithText("Hide diff").performClick()
        screen.onNodeWithText("**new**", substring = true).assertDoesNotExist()
    }

    @Config(sdk = [35], qualifiers = "w227dp-h227dp-round-watch")
    @Test fun inlineChartFenceRendersAsAChartNotJson() {
        show("""
            ```chart
            {"title":"Latency","type":"line","unit":"ms","items":[
             {"label":"Apr","value":14},{"label":"May","value":18},{"label":"Jun","value":12},{"label":"Jul","value":15}]}
            ```
        """)
        screen.onNodeWithText("Latency").assertIsDisplayed()
        screen.onNodeWithText("15 ms").assertIsDisplayed()
        screen.onNodeWithText("{", substring = true).assertDoesNotExist()
    }

    @Config(sdk = [35], qualifiers = "w227dp-h227dp-round-watch")
    @Test fun inlineMetricsFenceAppliesUnitsOnlyToNumbers() {
        show("""
            ```metrics
            {"title":"Checks","unit":"%","items":[
             {"label":"Pass","value":95,"delta":"+3"},{"label":"Run","value":"Done"}]}
            ```
        """)
        screen.onNodeWithText("95%").assertExists()
        screen.onNodeWithText("+3").assertExists()
        screen.onNodeWithText("Done").assertExists()
    }
}
