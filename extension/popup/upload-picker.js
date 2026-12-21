(function attachManagerUploadPicker(globalScope) {
  "use strict";

  // Choosing where selected media are uploaded (Immich and other connected
  // servers) before the Upload page takes over.
  function create(deps) {
    const {
      createPreviewId, elements, errorText, galleryCollectionRunning, renderedDownloadItems,
      requireValidFilenameTemplate, selectedDownloadableImages, setNotice, showWorkspace, state
    } = deps;
    const { t, tn, localize } = globalScope.AnyDownloadI18n;
    const { hostPermissionPatternsForImages } = globalScope.AnyDownloadManagerHelpers;
    const Immich = globalThis.ImageDownloaderImmich;
    const Integrations = globalThis.AnyDownloadIntegrations;
    let uploadClient = null;
    let uploadConnections = [];
    let uploadPickerItems = [];
    let uploadPickerBusy = false;
    // Counts openings, so work left over from a closed dialog changes nothing.
    let uploadPickerOpening = 0;

    // Like setNotice, this also shows errors that Immich and the integration
    // client report in English.
    function disposeUploadClient() {
      uploadClient?.dispose();
      uploadClient = null;
    }

    function uploadPickerError(message = "") {
      elements["upload-destination-error"].textContent = localize(message);
      elements["upload-destination-error"].hidden = !message;
    }

    function selectedUploadConnection() {
      return uploadConnections.find((connection) => connection.id === elements["upload-connection-select"].value);
    }

    function seedUploadAlbums(preferredId = "", preferredName = "") {
      const select = elements["upload-album-select"];
      const library = document.createElement("option");
      library.value = "";
      library.textContent = t("Library — no album");
      select.replaceChildren(library);
      const savedId = preferredId || selectedUploadConnection()?.defaultAlbumId || "";
      if (savedId) {
        const saved = document.createElement("option");
        saved.value = savedId;
        saved.textContent = preferredName || t("Saved default album — refreshing…");
        select.append(saved);
        select.value = savedId;
      } else {
        select.value = "";
      }
    }

    function renderUploadPicker() {
      const connection = selectedUploadConnection();
      elements["upload-connection-select"].disabled = uploadPickerBusy || !uploadConnections.length;
      elements["upload-album-select"].disabled = uploadPickerBusy || !connection;
      elements["confirm-upload-destination-button"].disabled = uploadPickerBusy || !connection || !uploadPickerItems.length;
      elements["confirm-upload-destination-button"].textContent = uploadPickerBusy ? t("Preparing…") : t("Upload selected");
    }

    async function refreshUploadAlbumOptions(connection, preferredId = "") {
      const albums = await uploadClient.withCredential(connection, (credential, { signal }) =>
        Immich.listAlbums(credential, { signal }));
      const desired = preferredId || connection.defaultAlbumId || "";
      seedUploadAlbums();
      for (const album of albums) {
        const existing = [...elements["upload-album-select"].children].find((option) => option.value === album.id);
        if (existing) {
          existing.textContent = album.name;
          continue;
        }
        const option = document.createElement("option");
        option.value = album.id;
        option.textContent = album.name;
        elements["upload-album-select"].append(option);
      }
      elements["upload-album-select"].value = albums.some((album) => album.id === desired) ? desired : "";
    }

    async function openUploadDestination() {
      if (state.incognito || state.busy || galleryCollectionRunning()) return;
      const images = selectedDownloadableImages();
      if (/^https:\/\/web\.telegram\.org\//i.test(state.pageUrl)) {
        setNotice(t("Download Telegram media first, then select the saved files in Uploads."), "error");
        return;
      }
      if (!images.length || images.length > 500) {
        setNotice(t("Choose between 1 and 500 images or videos to upload."), "error");
        return;
      }
      if (images.some((item) => item && item.sourceProvider === "youtube")) {
        setNotice(t("Download YouTube videos first, then choose the saved file from Uploads. Expiring YouTube provider links cannot be sent directly to Immich."), "error");
        return;
      }
      const template = requireValidFilenameTemplate();
      if (!template) return;
      uploadPickerItems = renderedDownloadItems(images, template.value).map(({ url, filename, mediaType }) =>
        ({ url, filename, mediaType }));
      const counts = uploadPickerItems.reduce((result, item) => {
        result[item.mediaType] += 1;
        return result;
      }, { image: 0, video: 0 });
      const imagesReady = counts.image
        ? tn(counts.image, "{count} image", "{count} images", { count: counts.image.toLocaleString() })
        : "";
      const videosReady = counts.video
        ? tn(counts.video, "{count} video", "{count} videos", { count: counts.video.toLocaleString() })
        : "";
      elements["upload-destination-summary"].textContent = imagesReady && videosReady
        ? t("{images} and {videos} ready to upload.", { images: imagesReady, videos: videosReady })
        : t("{files} ready to upload.", { files: imagesReady || videosReady });
      const opening = ++uploadPickerOpening;
      elements["upload-destination-dialog"].showModal();
      elements["upload-destination-dialog"].focus({ preventScroll: true });
      uploadPickerError();
      uploadPickerBusy = true;
      renderUploadPicker();
      try {
        if (!Integrations || !Immich) throw new Error(t("Immich uploads are unavailable. Reopen AnyDownload and try again."));
        uploadClient ||= Integrations.create(browser);
        const account = await uploadClient.status();
        if (!account.signedIn) throw new Error(t("Sign in on the Account page before uploading to Immich."));
        const connections = await uploadClient.list();
        if (opening !== uploadPickerOpening) return;
        uploadConnections = connections;
        const select = elements["upload-connection-select"];
        select.replaceChildren(...uploadConnections.map((connection) => {
          const option = document.createElement("option");
          option.value = connection.id;
          option.textContent = `Immich · ${connection.serverUrl}`;
          return option;
        }));
        if (!uploadConnections.length) {
          const option = document.createElement("option");
          option.value = "";
          option.textContent = t("No connected Immich servers");
          select.append(option);
          select.value = "";
          throw new Error(t("Connect an Immich server in Integrations before uploading."));
        }
        select.value = uploadConnections[0].id;
        seedUploadAlbums();
        try {
          await refreshUploadAlbumOptions(uploadConnections[0]);
        } catch (error) {
          if (opening !== uploadPickerOpening) return;
          elements["upload-album-select"].value = "";
          uploadPickerError(t("Albums could not be refreshed. Library upload remains available. ({error})", { error: errorText(error) }));
        }
      } catch (error) {
        if (opening !== uploadPickerOpening) return;
        uploadConnections = [];
        uploadPickerError(error && error.message ? error.message : String(error));
      } finally {
        if (opening === uploadPickerOpening) {
          uploadPickerBusy = false;
          renderUploadPicker();
        }
      }
    }

    async function changeUploadConnection() {
      if (uploadPickerBusy) return;
      const connection = selectedUploadConnection();
      if (!connection) return;
      const opening = uploadPickerOpening;
      uploadPickerBusy = true;
      uploadPickerError();
      seedUploadAlbums();
      renderUploadPicker();
      try {
        await refreshUploadAlbumOptions(connection);
      } catch (error) {
        if (opening !== uploadPickerOpening) return;
        elements["upload-album-select"].value = "";
        uploadPickerError(t("Albums could not be refreshed. Library upload remains available. ({error})", { error: errorText(error) }));
      } finally {
        if (opening === uploadPickerOpening) {
          uploadPickerBusy = false;
          renderUploadPicker();
        }
      }
    }

    // Firefox closes the toolbar popup while it asks for access, and with it
    // whatever this page meant to do with the answer. Before asking, the action
    // (made by makeTask) is handed to the background, which does it once the
    // access is granted. The returned function waits for Firefox's answer and
    // takes the action back: it resolves to { granted, here }, where here is
    // false when the background already did it. Private windows keep their
    // actions to themselves.
    function holdUntilGranted(origins, makeTask) {
      const answer = (permission) => Promise.resolve(permission).then((granted) => ({ granted, here: true }));
      if (state.incognito || !origins.length) return answer;
      const id = createPreviewId();
      const send = (message) => {
        try {
          return Promise.resolve(browser.runtime.sendMessage({ type: "PERMISSION_FOLLOW_UP", id, ...message }));
        } catch (error) {
          return Promise.reject(error);
        }
      };
      try {
        send({ action: "hold", origins, task: makeTask() }).catch(() => undefined);
      } catch (_error) {
        return answer;
      }
      const claim = () => send({ action: "claim" }).then((reply) => !(reply && reply.ok && reply.started), () => true);
      return (permission) => Promise.resolve(permission).then(
        (granted) => claim().then((here) => ({ granted, here })),
        (error) => claim().then(() => Promise.reject(error)));
    }

    async function confirmUploadDestination() {
      if (uploadPickerBusy || !uploadPickerItems.length) return;
      const connection = selectedUploadConnection();
      if (!connection) return;
      const albumId = elements["upload-album-select"].value || null;
      const albumOption = [...elements["upload-album-select"].children].find((option) => option.value === albumId);
      const origins = new Set([Immich.permissionPattern(connection.serverUrl),
        ...hostPermissionPatternsForImages(uploadPickerItems)]);
      const albumName = albumId ? String(albumOption?.textContent || "").slice(0, 200) : "";
      let permission;
      let uploadAnswer = holdUntilGranted([]);
      try {
        uploadAnswer = holdUntilGranted([...origins], () => ({
          kind: "upload", connectionId: connection.id, albumId, albumName, windowId: state.sourceWindowId,
          items: uploadPickerItems.map((item) => ({ ...item }))
        }));
        permission = browser.permissions.request({ origins: [...origins] });
      } catch (error) {
        uploadAnswer(Promise.reject(error)).catch(() => undefined);
        uploadPickerError(t("Firefox could not request access to the server and source media hosts."));
        return;
      }
      const opening = uploadPickerOpening;
      const cancelled = () => opening !== uploadPickerOpening || !elements["upload-destination-dialog"].open;
      const id = createPreviewId();
      const key = `uploadJobRequest:${id}`;
      uploadPickerBusy = true;
      uploadPickerError();
      renderUploadPicker();
      try {
        const access = await uploadAnswer(permission);
        // Cancel was pressed while Firefox still asked for the access.
        if (access.here && cancelled()) return;
        if (!access.granted) throw new Error(t("Server and source-media access is required to upload to Immich."));
        if (!access.here) {
          // The background opened the upload in a tab of its own.
          elements["upload-destination-dialog"].close();
          return;
        }
        await browser.storage.session.set({ [key]: {
          createdAt: Date.now(), incognito: false, autoStart: true,
          connectionId: connection.id, albumId, albumName,
          items: uploadPickerItems.map((item) => ({ ...item }))
        } });
        elements["upload-destination-dialog"].close();
        showWorkspace("upload", `request=${encodeURIComponent(id)}`);
      } catch (error) {
        await browser.storage.session.remove(key).catch(() => undefined);
        if (cancelled()) return;
        uploadPickerError(error && error.message ? error.message : t("Firefox could not start the upload. Please try again."));
      } finally {
        if (opening === uploadPickerOpening) {
          uploadPickerBusy = false;
          renderUploadPicker();
        }
      }
    }

    return {
      changeUploadConnection, confirmUploadDestination, disposeUploadClient, holdUntilGranted,
      openUploadDestination
    };
  }

  const api = Object.freeze({ create });
  globalScope.AnyDownloadManagerUploadPicker = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis === "object" ? globalThis : this);
