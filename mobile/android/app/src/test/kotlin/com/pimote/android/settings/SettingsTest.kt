package com.pimote.android.settings

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.stringSetPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir

class SettingsTest {
    @TempDir lateinit var directory: File

    private suspend fun launchApp(legacy: Boolean = false, multi: Boolean = false, test: suspend (Settings, suspend () -> Collection<Any>) -> Unit) {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val file = directory.resolve("settings.preferences_pb")
        val store = PreferenceDataStoreFactory.create(scope = scope) { file }
        try {
            if (legacy) store.edit {
                it[stringPreferencesKey("pimote_origin")] = "https://WORK.example:443/"
                it[stringPreferencesKey("pimote_user")] = "  dev  "
                it[stringPreferencesKey("access_client_id")] = "work.access"
                it[stringPreferencesKey("access_client_secret_blob_b64")] = "obsolete-token"
            }
            if (multi) store.edit {
                it[stringSetPreferencesKey("server_ids")] = setOf("work", "home")
                it[stringPreferencesKey("phone_server")] = "work"
                it[stringPreferencesKey("work.origin")] = "https://work.example"
                it[stringPreferencesKey("work.user")] = "dev"
                it[stringPreferencesKey("work.client")] = "old-client"
                it[stringPreferencesKey("work.secret")] = "obsolete-token"
                it[booleanPreferencesKey("work.notifications")] = true
                it[stringPreferencesKey("home.origin")] = "https://home.example"
            }
            val settings = SettingsImpl(store, scope)
            settings.loaded.first { it }
            assertFalse(settings.loadFailed.value)
            test(settings) { store.data.first().asMap().values }
        } finally {
            scope.coroutineContext[Job]!!.cancelAndJoin()
        }
    }

    @Test fun `Calls upgrades retain the profile and require browser sign-in without keeping credentials`() = runBlocking {
        launchApp(legacy = true) { app, disk ->
            val work = checkNotNull(app.current.value)
            assertEquals("https://work.example", work.pimoteOrigin)
            assertEquals("dev", work.user)
            assertTrue(work.oauth)
            assertFalse(disk().contains("work.access"))
            assertFalse(disk().contains("obsolete-token"))
        }
    }

    @Test fun `saved connections lose old credentials without changing selection or network-only accounts`() = runBlocking {
        repeat(2) { attempt ->
            launchApp(multi = attempt == 0) { app, disk ->
                val work = checkNotNull(app.current.value)
                assertEquals("work", work.id)
                assertTrue(work.oauth)
                assertFalse(work.hasRequiredGrant(emptyMap()))
                assertTrue(work.notifications)
                assertFalse(app.servers.value.single { it.id == "home" }.oauth)
                assertFalse(disk().contains("old-client"))
                assertFalse(disk().contains("obsolete-token"))
            }
        }
    }

    @Test fun `switching profiles keeps call pinned and removal invalidates stale actions`() = runBlocking {
        launchApp { app, _ ->
            val original = Settings.Config("https://work.example", user = "dev", oauth = true)
            val work = app.save(original)
            val other = app.save(Settings.Config(work.pimoteOrigin, user = "review"))
            assertEquals(work, app.pin(work.id))
            assertTrue(app.select(other.id))
            assertFalse(checkNotNull(app.current.value).oauth)
            assertNull(app.pin(other.id))
            app.unpin(other.id)
            rejected { app.remove(work.id) }
            rejected { app.save(work.copy(oauth = false)) }
            app.unpin(work.id)
            app.remove(work.id)
            assertEquals(other, app.current.value)
            val replacement = app.save(original)
            assertNotEquals(work.id, replacement.id)
            assertFalse(app.select(work.id))
            assertNull(app.pin(work.id))
            rejected { app.setNotifications(work.id, true) }
            rejected { app.save(work) }
            assertEquals(other, app.current.value)
            app.remove(other.id)
            assertNull(app.current.value)
            assertEquals(replacement, app.servers.value.single())
        }
    }

    @Test fun `an empty selection survives restart until a new server is added or selected`() = runBlocking {
        launchApp { app, _ ->
            val first = app.save(Settings.Config("https://first.example"))
            val second = app.save(Settings.Config("https://second.example"))
            assertEquals(first, app.current.value)
            app.remove(first.id)
            app.save(second.copy(label = "Renamed"))
            assertNull(app.current.value)
        }
        launchApp { app, _ ->
            assertNull(app.current.value)
            val third = app.save(Settings.Config("https://third.example"))
            assertEquals(third, app.current.value)
        }
    }

    @Test fun `explicit sign-out disables alerts and persists only for that OAuth profile`() = runBlocking {
        launchApp { app, _ ->
            val work = app.save(Settings.Config("https://work.example", oauth = true))
            app.save(Settings.Config(work.pimoteOrigin, user = "personal", oauth = true))
            app.setNotifications(work.id, true)
            app.setSiteCalls(work.id, true)
        }
        launchApp { app, _ ->
            val work = checkNotNull(app.current.value)
            assertTrue(work.siteCalls)
            assertFalse(app.servers.value.single { it.user == "personal" }.siteCalls)
            app.save(work.copy(signedOut = true))
        }
        launchApp { app, _ ->
            val work = checkNotNull(app.current.value)
            assertTrue(work.oauth)
            assertTrue(work.signedOut)
            assertFalse(work.siteCalls)
            rejected { app.setSiteCalls(work.id, true) }
            rejected { app.setNotifications(work.id, true) }
            assertFalse(work.notifications)
            assertFalse(work.hasRequiredGrant(mapOf(work.id to true)))
            assertFalse(app.servers.value.single { it.user == "personal" }.signedOut)
            app.save(work.copy(signedOut = false))
        }
        launchApp { app, _ -> assertFalse(checkNotNull(app.current.value).signedOut) }
    }

    @Test fun `changing sign-in mode on the phone persists across restarts`() = runBlocking {
        launchApp { app, _ -> app.save(Settings.Config("https://work.example", oauth = true)) }
        launchApp { app, _ ->
            val saved = checkNotNull(app.current.value)
            assertTrue(saved.oauth)
            app.save(saved.copy(oauth = false))
        }
        launchApp { app, _ -> assertFalse(checkNotNull(app.current.value).oauth) }
    }

    @Test fun `saving refuses ambiguous or untrusted destinations without rebinding a saved token`() = runBlocking {
        launchApp { app, _ ->
            val saved = app.save(Settings.Config("https://work.example/", user = " ", oauth = true))
            for (bad in listOf("http://work.example", "https://name@work.example", "https://work.example/path",
                "https://work.example?token", "https://work.example#fragment", "https://work.example/../")) {
                rejected { app.save(Settings.Config(bad)) }
            }
            rejected { app.save(Settings.Config("https://WORK.example:443/", user = " default ")) }
            rejected { app.save(saved.copy(pimoteOrigin = "https://other.example")) }
            rejected { app.save(saved.copy(user = "other")) }
            assertEquals(saved, app.servers.value.single())
        }
    }

    private suspend fun rejected(action: suspend () -> Unit) {
        assertTrue(runCatching { action() }.exceptionOrNull() is SettingsError)
    }
}
