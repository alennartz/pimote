package com.pimote.android.app

import android.app.Application
import android.content.Context

class PimoteApp : Application() {
    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        container = AppContainer(applicationContext)
        container.nativePush.start()
    }
}

val Context.pimoteContainer: AppContainer
    get() = (applicationContext as PimoteApp).container
