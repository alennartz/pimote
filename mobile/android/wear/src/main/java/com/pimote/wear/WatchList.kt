package com.pimote.wear

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.wear.compose.material3.onehandedgesture.*
import kotlinx.coroutines.launch
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.TransformingLazyColumn
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnScope
import androidx.wear.compose.foundation.lazy.rememberTransformingLazyColumnState
import androidx.wear.compose.material3.Button
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.ColorScheme
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.Text

internal val WatchColors = ColorScheme(
    background = Color.Black,
    primary = Color(0xFF80F5CB),
    onPrimary = Color(0xFF002D22),
    primaryContainer = Color(0xFF114538),
    onPrimaryContainer = Color(0xFFCCFFEB),
    onBackground = Color(0xFFF2F8F6),
    surfaceContainer = Color(0xFF192622),
    onSurface = Color(0xFFF2F8F6),
    onSurfaceVariant = Color(0xFFB4C6C0),
)
internal val LocalBusy = compositionLocalOf { false }

@Composable
internal fun WatchList(
    notice: String? = null,
    primary: PrimaryAction? = null,
    content: TransformingLazyColumnScope.() -> Unit,
) = key(notice) {
    val screen = LocalConfiguration.current
    val scroll = rememberTransformingLazyColumnState()
    val scope = rememberCoroutineScope()
    val hint = remember { OneHandedGestureScrollIndicatorState() }
    val gesture = rememberOneHandedGestureConfiguration(
        OneHandedGestureAction.Primary, gestureId = "read", priority = OneHandedGesturePriority.Scrollable,
    )
    val scrolling = !LocalBusy.current && scroll.canScrollForward
    val indicator: @Composable BoxScope.() -> Unit = {
        OneHandedGestureScrollIndicator(gesture, hint, scroll, Modifier.align(Alignment.CenterEnd))
    }
    val inset = screen.screenWidthDp.dp * 0.085f
    val vertical = screen.screenHeightDp.dp * 0.17f
    val margins = PaddingValues(horizontal = inset, vertical = vertical)
    val list: @Composable BoxScope.(PaddingValues) -> Unit = { padding ->
        val layout = Modifier.fillMaxSize()
        TransformingLazyColumn(
            modifier = if (!scrolling) layout else layout.oneHandedGesture(
                gestureConfiguration = gesture,
                onGestureLabel = "Scroll down",
                onGestureAvailable = { scope.launch { hint.showIndicator() } },
                onGesture = { OneHandedGestureDefaults.scrollDown(scroll, wrapAround = false) },
            ),
            state = scroll,
            contentPadding = padding,
            verticalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterVertically),
        ) {
            if (notice != null) item {
                Text(notice, color = WatchColors.error, textAlign = TextAlign.Center)
            }
            content()
        }
    }
    if (primary == null) {
        ScreenScaffold(scrollState = scroll, contentPadding = margins, scrollIndicator = indicator, content = list)
    } else {
        ScreenScaffold(scrollState = scroll, contentPadding = margins, scrollIndicator = indicator,
            edgeButton = { ActionButton(primary, scroll) }, content = list)
    }
}

internal fun TransformingLazyColumnScope.counts(summary: Summary, done: Boolean) = item {
    val active = SpanStyle(color = WatchColors.primary)
    val muted = SpanStyle(color = WatchColors.onSurfaceVariant)
    Text(
        buildAnnotatedString {
            withStyle(if (done) muted else active) { append("${summary.waiting} Waiting") }
            withStyle(muted) { append("  ·  ") }
            withStyle(if (done) active else muted) { append("${summary.done} Done") }
        },
        textAlign = TextAlign.Center,
        style = MaterialTheme.typography.labelSmall,
    )
}

internal fun TransformingLazyColumnScope.heading(title: String, eyebrow: String? = null) = item {
    Column(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 5.dp).semantics(mergeDescendants = true) { heading() },
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        if (eyebrow != null) Text(
            eyebrow, color = WatchColors.primary,
            style = MaterialTheme.typography.labelSmall, textAlign = TextAlign.Center,
        )
        Text(
            title, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center,
            maxLines = 3, overflow = TextOverflow.Ellipsis,
        )
    }
}

private fun readingBlocks(text: String) = buildList {
    for (paragraph in text.splitToSequence("\n\n")) {
        if (paragraph.isBlank()) continue
        var start = 0
        while (paragraph.length - start > 512) {
            val limit = start + 512
            val end = (limit downTo limit - 128).firstOrNull { paragraph[it - 1].isWhitespace() }
                ?: if (paragraph[limit].isLowSurrogate()) limit - 1 else limit
            add(paragraph.substring(start, end))
            start = end
        }
        add(paragraph.substring(start))
    }
}

internal fun TransformingLazyColumnScope.message(text: String) {
    val paragraphs = readingBlocks(text)
    items(paragraphs.size) { index ->
        Text(
            paragraphs[index],
            modifier = Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 3.dp),
            style = MaterialTheme.typography.bodyLarge,
            lineHeight = 20.sp,
            textAlign = if (text.length < 60) TextAlign.Center else TextAlign.Start,
        )
    }
}

internal enum class Tone { Choice, Secondary, Quiet }

internal fun TransformingLazyColumnScope.command(
    label: String,
    tone: Tone = Tone.Secondary,
    detail: String? = null,
    enabled: Boolean = true,
    run: () -> Unit,
) = item {
    CommandButton(label, Modifier.fillMaxWidth(), tone, detail, enabled, ButtonDefaults.ContentPadding, run)
}

@Composable
internal fun CommandButton(
    label: String,
    modifier: Modifier,
    tone: Tone = Tone.Secondary,
    detail: String? = null,
    enabled: Boolean = true,
    padding: PaddingValues = PaddingValues(6.dp),
    run: () -> Unit,
) {
    Button(
        onClick = run,
        modifier = modifier,
        enabled = enabled && !LocalBusy.current,
        shape = RoundedCornerShape(16.dp),
        contentPadding = padding,
        colors = when (tone) {
            Tone.Choice -> ButtonDefaults.buttonColors(
                containerColor = WatchColors.primaryContainer,
                contentColor = WatchColors.onPrimaryContainer,
            )
            Tone.Secondary -> ButtonDefaults.filledTonalButtonColors()
            Tone.Quiet -> ButtonDefaults.childButtonColors(contentColor = WatchColors.onSurfaceVariant)
        },
    ) {
        Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
            if (detail != null) Text(label, style = MaterialTheme.typography.labelSmall, color = WatchColors.primary)
            Text(
                detail ?: label, maxLines = Int.MAX_VALUE,
                textAlign = if (tone == Tone.Choice && label.length > 35) TextAlign.Start else TextAlign.Center,
            )
        }
    }
}
