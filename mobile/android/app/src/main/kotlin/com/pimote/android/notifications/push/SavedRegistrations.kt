package com.pimote.android.notifications.push

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** No server credentials, message bodies or Web Push key material in the work queue. */
internal class SavedRegistrations(context: Context) : Registrations {
    private val prefs = context.getSharedPreferences("push_subscriptions", Context.MODE_PRIVATE)

    val serverIds: Set<String> get() = prefs.all.keys

    fun owner(instance: String): String? = serverIds.singleOrNull { instance in read(it).instances }

    override fun read(serverId: String): Registration {
        val value = prefs.getString(serverId, null) ?: return Registration()
        val json = JSONObject(value)
        val instances = json.getJSONObject("instances")
        val endpoints = json.getJSONArray("endpoints")
        return Registration(
            instances = instances.keys().asSequence().associateWith { instances.getString(it) },
            endpoints = (0 until endpoints.length()).mapTo(mutableSetOf()) { endpoints.getString(it) },
            activeEndpoint = json.opt("active") as? String,
            nativeSync = json.optBoolean("nativeSync"),
        )
    }

    override fun save(serverId: String, registration: Registration) {
        val value = if (registration == Registration()) null else JSONObject()
            .put("instances", JSONObject(registration.instances))
            .put("endpoints", JSONArray(registration.endpoints))
            .put("active", registration.activeEndpoint)
            .put("nativeSync", registration.nativeSync)
            .toString()
        check(prefs.edit().putString(serverId, value).commit())
    }
}
