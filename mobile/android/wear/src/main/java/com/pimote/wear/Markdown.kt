package com.pimote.wear

import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withAnnotation
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.em
import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TablesExtension
import org.commonmark.ext.task.list.items.TaskListItemMarker
import org.commonmark.ext.task.list.items.TaskListItemsExtension
import org.commonmark.node.*
import org.commonmark.parser.Parser

internal val chartReference = Regex("""\{\s*"ref"\s*:\s*"([0-9a-f]{12})"\s*\}""")

private val parser = Parser.builder().extensions(listOf(
    TablesExtension.create(), TaskListItemsExtension.create(),
    StrikethroughExtension.builder().requireTwoTildes(true).build(),
)).maxOpenBlockParsers(24).maxInlineNesting(24).build()

internal sealed interface ReadingBlock {
    data class Paragraph(
        val text: AnnotatedString,
        val heading: Int = 0,
        val quote: Boolean = false,
        val listDepth: Int = 0,
        val tableRow: Boolean = false,
    ) : ReadingBlock
    data class Picture(val source: String, val alt: String) : ReadingBlock
    data class Fence(val language: String, val source: String) : ReadingBlock
    data object Rule : ReadingBlock
}

private fun Node.children() = generateSequence(firstChild) { it.next }

private class InlineStyles(colors: WatchPalette) {
    val accent = SpanStyle(color = colors.primary, fontWeight = FontWeight.SemiBold)
    val link = SpanStyle(color = colors.link, textDecoration = TextDecoration.Underline)
    val code = SpanStyle(
        fontFamily = FontFamily.Monospace, fontSize = 0.92.em,
        color = colors.onPrimaryContainer, background = colors.primaryContainer,
    )
}

private fun AnnotatedString.Builder.inlines(parent: Node, styles: InlineStyles) {
    for (node in parent.children()) when (node) {
        is Text -> append(node.literal)
        is Code -> withStyle(styles.code) { append(node.literal) }
        is SoftLineBreak -> append(' ')
        is HardLineBreak -> append('\n')
        is StrongEmphasis -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { inlines(node, styles) }
        is Emphasis -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { inlines(node, styles) }
        is Strikethrough -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) { inlines(node, styles) }
        is Link -> withStyle(styles.link) {
            if (node.firstChild == null) append(node.destination.substringAfterLast('/')) else inlines(node, styles)
        }
        is Image -> withAnnotation("image", node.destination) {
            if (node.firstChild == null) append("Image") else inlines(node, styles)
        }
        is HtmlInline -> if (node.literal.matches(Regex("(?i)<br\\s*/?>"))) append('\n') else append(node.literal)
        else -> inlines(node, styles)
    }
}

// Keep individual lazy items small without splitting the Markdown before parsing it.
internal fun readingRanges(text: CharSequence) = buildList {
    var start = 0
    while (start < text.length) {
        val limit = minOf(start + 512, text.length)
        val end = if (limit == text.length) limit else {
            (limit downTo limit - 128).firstOrNull { text[it - 1].isWhitespace() }
                ?: if (text[limit].isLowSurrogate()) limit - 1 else limit
        }
        add(start until end)
        start = end
    }
}

private fun MutableList<ReadingBlock>.paragraph(text: AnnotatedString, heading: Int, quote: Boolean, indent: Int) {
    fun prose(start: Int, end: Int) {
        if (end <= start) return
        val part = text.subSequence(start, end)
        for (range in readingRanges(part)) {
            val chunk = part.subSequence(range.first, range.last + 1)
            if (chunk.isNotBlank()) add(ReadingBlock.Paragraph(chunk, heading, quote, indent))
        }
    }
    var start = 0
    for (image in text.getStringAnnotations("image", 0, text.length)) {
        prose(start, image.start)
        add(ReadingBlock.Picture(image.item, text.text.substring(image.start, image.end)))
        start = image.end
    }
    prose(start, text.length)
}

private fun MutableList<ReadingBlock>.table(table: TableBlock, styles: InlineStyles) {
    val head = table.firstChild
    val labels = head.firstChild.children().map { buildAnnotatedString { inlines(it, styles) } }.toList()
    val body = head.next
    if (body == null) {
        add(ReadingBlock.Paragraph(AnnotatedString(labels.joinToString(" · ")), tableRow = true))
        return
    }
    for (row in body.children()) {
        val fields = buildAnnotatedString {
            row.children().forEachIndexed { index, cell ->
                if (index > 0) append('\n')
                val label = labels[index]
                if (label.isNotBlank()) withStyle(styles.accent) { append(label); append("  ") }
                if (cell.firstChild == null) append("—") else inlines(cell, styles)
            }
        }
        for (range in readingRanges(fields)) {
            add(ReadingBlock.Paragraph(fields.subSequence(range.first, range.last + 1), tableRow = true))
        }
    }
}

private fun MutableList<ReadingBlock>.blocks(parent: Node, styles: InlineStyles, quote: Boolean = false, depth: Int = 0, marker: String = "") {
    for (node in parent.children()) when (node) {
        is Heading, is Paragraph -> {
            val text = buildAnnotatedString {
                if (marker.isNotEmpty() && (node.previous == null || node.previous is TaskListItemMarker)) withStyle(styles.accent) { append(marker) }
                inlines(node, styles)
            }
            paragraph(text, (node as? Heading)?.level ?: 0, quote, depth)
        }
        is ListBlock -> node.children().forEachIndexed { index, item ->
            val task = item.firstChild as? TaskListItemMarker
            val bullet = when {
                task != null -> if (task.isChecked) "✓  " else "□  "
                node is OrderedList -> "${(node.markerStartNumber ?: 1) + index}.  "
                else -> "•  "
            }
            blocks(item, styles, quote, depth + 1, bullet)
        }
        is BlockQuote -> blocks(node, styles, quote = true, depth = depth)
        is TableBlock -> table(node, styles)
        is ThematicBreak -> add(ReadingBlock.Rule)
        is FencedCodeBlock -> add(ReadingBlock.Fence(node.info.orEmpty().takeWhile { !it.isWhitespace() }.lowercase(), node.literal.removeSuffix("\n")))
        is IndentedCodeBlock -> add(ReadingBlock.Fence("", node.literal.removeSuffix("\n")))
        is HtmlBlock -> paragraph(AnnotatedString(node.literal), 0, quote, 0)
    }
}

internal fun parseMessage(text: String, colors: WatchPalette): List<ReadingBlock> =
    buildList { blocks(parser.parse(text), InlineStyles(colors)) }
