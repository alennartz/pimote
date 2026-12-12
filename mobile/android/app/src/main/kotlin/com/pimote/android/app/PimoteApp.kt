package com.pimote.android.app

import android.app.Application
import android.content.Context
import kotlinx.coroutines.launch

class PimoteApp : Application() {
    lateinit var container: AppContainer
        private set

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class, kotlinx.coroutines.FlowPreview::class)
    override fun onCreate() {
        super.onCreate()
        container = AppContainer(applicationContext)
        container.applicationScope.launch {
            container.settings.current.collect { config ->
                container.applyConnectionSettings()
                if (config != null) {
                    container.contactSyncRunner.start()
                    container.shortcutsRunner.start()
                }
            }
        }
    }
}

val Context.pimoteContainer: AppContainer
    get() = (applicationContext as PimoteApp).container
