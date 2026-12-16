package com.pimote.wear

import androidx.activity.compose.setContent
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
import androidx.wear.compose.foundation.lazy.TransformingLazyColumn
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnScope
import androidx.wear.compose.material3.MaterialTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w227dp-h227dp-round-watch")
class WatchVisualsTest {
    @get:Rule val screen = createAndroidComposeRule<MainActivity>()

    private fun show(content: TransformingLazyColumnScope.() -> Unit) {
        screen.runOnUiThread {
            screen.activity.setContent {
                MaterialTheme(colorScheme = WatchColors) { TransformingLazyColumn(content = content) }
            }
        }
    }

    @Test fun implicitMetricsApplyUnitsOnlyToNumbers() {
        show {
            visual("metrics", """{"title":"Checks","unit":"%","items":[
                {"label":"Pass","value":95,"delta":"+3"},{"label":"Run","value":"Done"}]}""")
        }
        screen.onNodeWithText("95%").assertExists()
        screen.onNodeWithText("+3").assertExists()
        screen.onNodeWithText("Done").assertExists()
    }

    @Test fun lineShowsLatestPointAndCanBeReadBackWithAccessibilityActions() {
        show {
            visual("chart", """{"type":"line","title":"Latency","unit":"ms","items":[
                {"label":"AM","value":18},{"label":"PM","value":15}]}""")
        }
        screen.onNodeWithText("PM").assertExists()
        screen.onNodeWithText("15 ms").assertExists()
        screen.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.SetProgress))
            .performSemanticsAction(SemanticsActions.SetProgress) { it(0f) }
        screen.onNodeWithText("AM").assertExists()
        screen.onNodeWithText("18 ms").assertExists()
    }

    @Test fun eventsAndPlacesExposeDatesNotesAndCoordinates() {
        show {
            visual("timeline", """{"events":[{"date":"May 4","title":"Fly","description":"Nonstop"}]}""")
            visual("map", """{"markers":[{"label":"Porto","lat":41.15,"lon":-8.61}]}""")
        }
        screen.onNodeWithText("May 4").assertExists()
        screen.onNodeWithText("Nonstop").assertExists()
        screen.onNodeWithText("Porto", substring = true).assertExists()
        screen.onNodeWithText("41.15°, -8.61°").assertExists()
    }

    @Test fun incompleteInvalidAndUnsupportedVisualsDoNotLeakSources() {
        show {
            visual("chart", """{"ref":"123456abcdef"}""")
            visual("metrics", """{"title":"Partial","items":[""")
            visual("map", """{"markers":[{"label":"Invalid","lat":91,"lon":0}]}""")
            visual("mermaid", "graph LR; A --> B")
        }
        screen.onNodeWithText("Chart unavailable").assertExists()
        screen.onNodeWithText("Metrics unavailable").assertExists()
        screen.onNodeWithText("Map unavailable").assertExists()
        screen.onNodeWithText("Mermaid diagram", substring = true).assertExists()
        screen.onNodeWithText("{", substring = true).assertDoesNotExist()
        screen.onNodeWithText("graph LR", substring = true).assertDoesNotExist()
    }
}
