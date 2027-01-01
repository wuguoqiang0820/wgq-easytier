package com.wgq.easytier

import android.app.Application
import android.content.Context
import com.wgq.easytier.core.MeshController
import com.wgq.easytier.data.StateStore

class EtdeckApp : Application() {
    lateinit var store: StateStore
        private set

    lateinit var controller: MeshController
        private set

    override fun onCreate() {
        super.onCreate()
        store = StateStore(this)
        controller = MeshController(this, store)
    }

    companion object {
        fun from(context: Context): EtdeckApp = context.applicationContext as EtdeckApp
    }
}
