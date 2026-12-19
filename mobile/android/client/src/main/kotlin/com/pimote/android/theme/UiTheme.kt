package com.pimote.android.theme

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Resolved server palette. CSS alpha is last; Android alpha is first. */
@ConsistentCopyVisibility
data class UiTheme internal constructor(
    val id: String,
    val dark: Boolean,
    private val ui: Map<String, Int>,
) {
    fun color(token: String): Int = ui[token] ?: fallback(dark).ui.getValue(token)

    fun toJson(): JsonObject = buildJsonObject {
        put("id", id)
        put("colorScheme", if (dark) "dark" else "light")
        put("ui", buildJsonObject {
            for ((token, color) in ui) {
                put(token, "#" + color.rotateLeft(8).toUInt().toString(16).padStart(8, '0'))
            }
        })
    }
}

fun decodeTheme(data: JsonElement): UiTheme? {
    if (data !is JsonObject) return null
    val id = (data["id"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
    if (id.isBlank() || id.length > 512) return null
    val dark = when ((data["colorScheme"] as? JsonPrimitive)?.content) {
        "light" -> false
        "dark" -> true
        else -> return null
    }
    val ui = data["ui"] as? JsonObject ?: return null
    if ("background" !in ui || "foreground" !in ui || "primary" !in ui || ui.size > 512) return null
    val argb = ui.mapValues { (token, value) ->
        val hex = (value as? JsonPrimitive)?.content ?: return null
        if (token.length > 128 || hex.length != 9 || hex[0] != '#') return null
        val rgba = hex.substring(1).toUIntOrNull(16) ?: return null
        rgba.toInt().rotateRight(8)
    }
    return UiTheme(id, dark, argb)
}

internal fun parseTheme(text: String): UiTheme? = try {
    decodeTheme(Json.parseToJsonElement(text))
} catch (_: IllegalArgumentException) {
    null
}

private fun bundled(name: String): UiTheme {
    val stream = checkNotNull(UiTheme::class.java.getResourceAsStream("/pimote/$name.json"))
    return checkNotNull(parseTheme(stream.bufferedReader().use { it.readText() }))
}

private val lightTheme by lazy { bundled("light") }
private val darkTheme by lazy { bundled("dark") }

fun fallback(dark: Boolean): UiTheme = if (dark) darkTheme else lightTheme
