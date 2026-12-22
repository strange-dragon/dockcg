<template>
    <div class="d-flex justify-content-center align-items-center">
        <div class="logo d-flex flex-column justify-content-center align-items-center">
            <object class="my-4" width="200" height="200" data="/icon.svg" />
            <div class="fs-4 fw-bold">Dockcg</div>
            <div>{{ $t("Version") }}: {{ $root.info.version }}</div>
            <div class="frontend-version">{{ $t("Frontend Version") }}: {{ $root.frontendVersion }}</div>

            <div v-if="!$root.isFrontendBackendVersionMatched" class="alert alert-warning mt-4" role="alert">
                ⚠️ {{ $t("Frontend Version do not match backend version!") }}
            </div>

            <button class="btn btn-primary mt-3" type="button" :disabled="pulling || $root.socketIO.selfUpdating" @click="updateDockcg">
                {{ $t(pulling || $root.socketIO.selfUpdating ? "dockcgUpdating" : "dockcgUpdate") }}
            </button>
            <div v-if="result" class="mt-2 small" role="status">{{ result }}</div>

            <div class="my-3 update-link"><a href="https://github.com/strange-dragon/dockcg/releases" target="_blank" rel="noopener">{{ $t("Check Update On GitHub") }}</a></div>

            <div class="mt-1">
                <div class="form-check">
                    <label><input v-model="settings.checkUpdate" type="checkbox" @change="saveSettings()" /> {{ $t("Show update if available") }}</label>
                </div>

                <div class="form-check">
                    <label><input v-model="settings.checkBeta" type="checkbox" :disabled="!settings.checkUpdate" @change="saveSettings()" /> {{ $t("Also check beta release") }}</label>
                </div>
            </div>
        </div>
    </div>
</template>

<script>
export default {
    computed: {
        settings() {
            return this.$parent.$parent.$parent.settings;
        },
        saveSettings() {
            return this.$parent.$parent.$parent.saveSettings;
        },
        settingsLoaded() {
            return this.$parent.$parent.$parent.settingsLoaded;
        },
    },

    data() {
        return {
            pulling: false,
            result: "",
        };
    },
    methods: {
        updateDockcg() {
            this.pulling = true;
            this.result = "";
            this.$root.getSocket().timeout(600000).emit("agent", "", "updateDockcg", (error, res) => {
                this.pulling = false;
                if (error || !res?.ok) {
                    this.result = res?.msg || this.$t("dockcgUpdateTimeout");
                } else if (res.status === "restarting") {
                    this.$root.watchDockcgUpdate(res.target);
                } else {
                    this.result = this.$t(res.status === "current" ? "dockcgCurrent" : "imageSelfNeedsRestart");
                }
            });
        },
    }
};
</script>

<style lang="scss" scoped>
.logo {
    margin: 4em 1em;
}

.update-link {
    font-size: 0.8em;
}

.frontend-version {
    font-size: 0.9em;
    color: #cccccc;

    .dark & {
        color: #333333;
    }
}

</style>
