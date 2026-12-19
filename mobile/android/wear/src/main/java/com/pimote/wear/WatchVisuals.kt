package com.pimote.wear

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnScope
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.Text
import kotlinx.serialization.json.*
import kotlin.math.abs
import kotlin.math.roundToInt

internal fun TransformingLazyColumnScope.visual(language: String, source: String) {
    if (language == "mermaid") return visualNotice("Mermaid diagram · View on the web")
    try {
        require(source.length <= 128 * 1024)
        val data = Json.parseToJsonElement(source).jsonObject
        when (language) {
            "timeline" -> timeline(data)
            "map" -> places(data)
            "chart", "metrics" -> {
                val type = data.optionalText("type") ?: if (language == "metrics") "metrics" else null
                require(language == "chart" || type == "metrics")
                val title = data.text("title", 100)
                val unit = data.optionalText("unit", 16)
                if (type == "metrics") metrics(data, title, unit) else {
                    require(type == "line" || type == "bar")
                    chart(data, title, unit, bars = type == "bar")
                }
            }
        }
    } catch (_: IllegalArgumentException) {
        visualNotice("${language.replaceFirstChar { it.uppercase() }} unavailable")
    }
}

private fun TransformingLazyColumnScope.visualNotice(label: String) = item {
    Text(label, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall, textAlign = TextAlign.Center)
}

private fun JsonObject.text(key: String, limit: Int = Int.MAX_VALUE): String {
    val value = requireNotNull(get(key)).jsonPrimitive
    val text = value.content
    require(value.isString && text.isNotBlank() && text.codePointCount(0, text.length) <= limit)
    return text.trim()
}

private fun JsonObject.optionalText(key: String, limit: Int = Int.MAX_VALUE) = if (key in this) text(key, limit) else null

private fun JsonObject.number(key: String): Double {
    val value = requireNotNull(get(key)).jsonPrimitive
    require(!value.isString)
    return value.double.also { require(it.isFinite()) }
}

private fun <T> JsonObject.records(key: String, count: IntRange = 1..100, parse: (JsonObject) -> T): List<T> {
    val array = requireNotNull(get(key)).jsonArray
    require(array.size in count)
    return array.map { parse(it.jsonObject) }
}

private fun Double.display(unit: String? = null) = toString().removeSuffix(".0") + when (unit) {
    null -> ""
    "%" -> "%"
    else -> " $unit"
}

@Composable
private fun VisualCard(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    Column(
        modifier.fillMaxWidth().semantics(mergeDescendants = true) {}
            .background(MaterialTheme.colorScheme.surfaceContainer, RoundedCornerShape(16.dp))
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
        content = content,
    )
}

@Composable
private fun Caption(text: String) {
    Text(text, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.labelSmall,
        maxLines = 2, overflow = TextOverflow.Ellipsis)
}

@Composable
private fun Reading(label: String, value: String) {
    Caption(label)
    Text(value, color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.titleMedium,
        maxLines = 2, overflow = TextOverflow.Ellipsis)
}

private class Metric(val label: String, val value: String, val delta: String?)

private fun TransformingLazyColumnScope.metrics(data: JsonObject, title: String, unit: String?) {
    val readings = data.records("items", 1..6) { item ->
        val value = if (item["value"]?.jsonPrimitive?.isString == true) item.text("value", 48) else item.number("value").display(unit)
        Metric(item.text("label", 48), value, item.optionalText("delta", 32))
    }
    heading(title)
    items(readings.size) { index ->
        val metric = readings[index]
        VisualCard {
            Reading(metric.label, metric.value)
            metric.delta?.let { Caption(it) }
        }
    }
}

private data class Point(val label: String, val value: Double)

private class Scale(points: List<Point>, bars: Boolean) {
    val min = points.minOf { it.value }.let { if (bars) minOf(it, 0.0) else it }
    val max = points.maxOf { it.value }.let { if (bars) maxOf(it, 0.0) else it }
    // Normalize before subtraction: two finite endpoints can span more than Double.MAX_VALUE.
    private val scale = maxOf(abs(min), abs(max))
    fun position(value: Double): Float = if (min == max) 0.5f else
        ((value / scale - min / scale) / (max / scale - min / scale)).toFloat()
}

private fun TransformingLazyColumnScope.chart(data: JsonObject, title: String, unit: String?, bars: Boolean) {
    val points = data.records("items", if (bars) 1..24 else 2..512) { item ->
        require("delta" !in item)
        Point(item.text("label", 48), item.number("value"))
    }
    val scale = Scale(points, bars)
    heading(title)
    if (!bars) return item { LineChart(points, scale, unit) }
    val zero = scale.position(0.0)
    items(points.size) { index ->
        val point = points[index]
        VisualCard {
            val colors = LocalWatchPalette.current
            Reading(point.label, point.value.display(unit))
            Canvas(Modifier.fillMaxWidth().height(10.dp)) {
                val start = Offset(size.width * zero, center.y)
                val end = Offset(size.width * scale.position(point.value), center.y)
                drawLine(colors.onSurface.copy(alpha = 0.14f), Offset(0f, center.y), Offset(size.width, center.y), 5.dp.toPx())
                drawLine(colors.chart, start, end, 5.dp.toPx())
                if (zero > 0 && zero < 1) drawLine(colors.onSurfaceVariant,
                    Offset(start.x, 0f), Offset(start.x, size.height), 1.dp.toPx())
            }
        }
    }
}

@Composable
private fun LineChart(points: List<Point>, scale: Scale, unit: String?) {
    val last = points.lastIndex
    var selected by remember(points) { mutableIntStateOf(last) }
    val point = points[selected]
    val value = point.value.display(unit)
    VisualCard(Modifier.semantics {
        stateDescription = "${point.label}: $value"
        progressBarRangeInfo = ProgressBarRangeInfo(selected.toFloat(), 0f..last.toFloat(), last - 1)
        setProgress {
            selected = it.roundToInt().coerceIn(0, last)
            true
        }
    }) {
        val colors = LocalWatchPalette.current
        Reading(point.label, value)
        Canvas(Modifier.fillMaxWidth().height(48.dp).padding(horizontal = 4.dp).pointerInput(points) {
            detectTapGestures { selected = (it.x / size.width * last).roundToInt().coerceIn(0, last) }
        }) {
            val inset = 5.dp.toPx()
            fun x(i: Int) = size.width * i / last
            fun y(i: Int) = inset + (size.height - 2 * inset) * (1 - scale.position(points[i].value))
            for (row in listOf(inset, center.y, size.height - inset)) {
                drawLine(colors.onSurface.copy(alpha = 0.14f), Offset(0f, row), Offset(size.width, row))
            }
            val path = Path().apply {
                moveTo(x(0), y(0))
                for (i in 1..last) lineTo(x(i), y(i))
            }
            drawPath(path, colors.chart, style = Stroke(width = 2.dp.toPx()))
            drawCircle(colors.onSurface, 3.5.dp.toPx(), Offset(x(selected), y(selected)))
        }
        if (scale.min != scale.max) Caption("${scale.min.display(unit)} – ${scale.max.display(unit)}")
    }
}

private class Event(val date: String, val title: String, val description: String?)

private fun TransformingLazyColumnScope.timeline(data: JsonObject) {
    val events = data.records("events") { Event(it.text("date"), it.text("title"), it.optionalText("description")) }
    heading(data.optionalText("title") ?: "Timeline")
    items(events.size) { index ->
        val colors = LocalWatchPalette.current
        val event = events[index]
        Column(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}.drawBehind {
            val dot = Offset(8.dp.toPx(), 9.dp.toPx())
            if (index < events.lastIndex) drawLine(colors.primaryContainer, dot, Offset(dot.x, size.height), 2.dp.toPx())
            drawCircle(colors.primary, 3.dp.toPx(), dot)
        }.padding(start = 19.dp, end = 6.dp, bottom = 4.dp)) {
            Caption(event.date)
            Text(event.title, style = MaterialTheme.typography.labelMedium, maxLines = 3, overflow = TextOverflow.Ellipsis)
            event.description?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant,
                    maxLines = 5, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

private class Place(val label: String, val lat: Double, val lon: Double)

private fun TransformingLazyColumnScope.places(data: JsonObject) {
    val markers = data.records("markers") {
        val place = Place(it.text("label"), it.number("lat"), it.number("lon"))
        require(abs(place.lat) <= 90 && abs(place.lon) <= 180)
        place
    }
    heading(data.optionalText("title") ?: "Places")
    items(markers.size) { index ->
        val place = markers[index]
        VisualCard {
            Text("${index + 1}. ${place.label}", style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.primary, maxLines = 3, overflow = TextOverflow.Ellipsis)
            Caption("${place.lat.display()}°, ${place.lon.display()}°")
        }
    }
}
