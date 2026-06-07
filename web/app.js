/**
 * MkvRefinery web UI script
 *
 * Implements a lightweight frontend that:
 * - Performs a two-step scan (/api/list then /api/info) with progress display
 * - Renders a table with one column per track (grouped by language/type)
 * - Supports row selection (single, ctrl/cmd toggle, shift-range)
 * - Supports cell selection (ctrl/cmd to pick arbitrary cells, shift-range within column)
 * - Provides context menus on track cells and title cells
 * - Batch operations with progress reporting
 */

let selectedRows = new Set();
let selectedTrack = null; // {type, name}
let selectedCells = new Set(); // keys: `${path}::${type}::${name}` for arbitrary cell selection
let currentFiles = [];
let currentColAudio = [];
let currentColSubs = [];
let lastSelectedIndex = null;
let lastSelectedCell = null; // {idx,path,type,name}
let cancelRequested = false;

/**
 * saveLastPath
 *
 * Remember the last scanned directory in local storage, if available.
 * This allows the UI to restore the previous scan path on refresh.
 *
 * @param {string} path - Directory path to persist.
 */
function saveLastPath(path) {
  try {
    localStorage.setItem('mkv_last_dir', path);
  } catch (e) {
    // ignore storage failures when localStorage is unavailable or blocked
  }
}

/**
 * loadLastPath
 *
 * Read the previously saved scan path from local storage.
 * Returns an empty string when storage is not available.
 *
 * @returns {string} previously stored path or empty string.
 */
function loadLastPath() {
  try {
    return localStorage.getItem('mkv_last_dir') || '';
  } catch (e) {
    return '';
  }
}

document.getElementById('path').value = loadLastPath();

/**
 * updateSelectedCells
 *
 * Refresh the visual selected-cell state for every rendered track cell.
 * This keeps the DOM synchronized with the `selectedCells` set.
 */
function updateSelectedCells() {
  document.querySelectorAll('.track-cell').forEach((cell) => {
    const cellKey = `${cell.closest('tr').dataset.path}::${cell.dataset.trackType}::${cell.dataset.trackName}`;

    if (selectedCells.has(cellKey)) {
      cell.classList.add('selected-cell');
    } else {
      cell.classList.remove('selected-cell');
    }
  });
}

/**
 * selectColumn
 *
 * Toggle selection for all cells in the specified track column.
 * If every matching cell is already selected, this clears the selection;
 * otherwise it selects all matching cells.
 *
 * @param {string} type - Track type to select, e.g. 'audio' or 'subtitles'.
 * @param {string} name - Track name or language label.
 */
function selectColumn(type, name) {
  const columnKeys = [];

  for (const file of currentFiles) {
    if ((file.tracks || []).some((track) => track.type === type && track.name === name)) {
      columnKeys.push(`${file.path}::${type}::${name}`);
    }
  }

  const allSelected = columnKeys.length > 0 && columnKeys.every((key) => selectedCells.has(key));

  if (allSelected) {
    columnKeys.forEach((key) => selectedCells.delete(key));
  } else {
    columnKeys.forEach((key) => selectedCells.add(key));
  }

  selectedTrack = null;
  updateSelectedCells();
}

/**
 * selectAllRows
 *
 * Toggle selection for every rendered row in the file table.
 * When all rows are selected, this clears the selection; otherwise it selects all.
 */
function selectAllRows() {
  const allPaths = currentFiles.map((file) => file.path);
  const allSelected = allPaths.length > 0 && allPaths.every((path) => selectedRows.has(path));

  if (allSelected) {
    selectedRows.clear();
  } else {
    selectedRows = new Set(allPaths);
  }

  document.querySelectorAll('#files tbody tr').forEach((tr) => {
    const filePath = tr.dataset.path;

    if (filePath && selectedRows.has(filePath)) {
      tr.classList.add('selected-row');
    } else {
      tr.classList.remove('selected-row');
    }
  });
}

/**
 * setTopProgress
 *
 * Update and show the top progress bar and optional status text.
 *
 * @param {number} total - Total number of items to process.
 * @param {number} current - Number of items completed so far.
 * @param {string} statusText - Optional status text to display.
 */
function setTopProgress(total, current, statusText) {
  const pWrap = document.getElementById('progress');
  const pbar = document.getElementById('pbar');
  const ptext = document.getElementById('ptext');

  pbar.max = total;
  pbar.value = current;
  ptext.innerText = `${current} / ${total}`;
  pWrap.style.display = 'block';

  if (statusText) {
    document.getElementById('status').innerText = statusText;
  }
}

/**
 * hideTopProgress
 *
 * Hide the top progress indicator when no operation is running.
 */
function hideTopProgress() {
  document.getElementById('progress').style.display = 'none';
}

/**
 * setCancelButtonVisible
 *
 * Show or hide the scan/batch cancel button.
 *
 * @param {boolean} visible - True to display the cancel button.
 */
function setCancelButtonVisible(visible) {
  const btn = document.getElementById('btn-cancel');

  if (!btn) {
    return;
  }

  btn.style.display = visible ? 'inline-block' : 'none';
}

/**
 * resetCancel
 *
 * Reset cancellation state to allow a new scan or batch operation.
 */
function resetCancel() {
  cancelRequested = false;
  setCancelButtonVisible(true);

  const btn = document.getElementById('btn-cancel');
  if (btn) {
    btn.disabled = false;
  }
}

/**
 * requestCancel
 *
 * Mark the current scan or batch operation as cancelled.
 * The current in-flight request is allowed to complete, but no further
 * queued operations will be started.
 */
function requestCancel() {
  cancelRequested = true;

  const btn = document.getElementById('btn-cancel');
  if (btn) {
    btn.disabled = true;
  }

  document.getElementById('status').innerText = 'Cancel requested; waiting for current operations to finish...';
}

/**
 * getActionDescription
 *
 * Build a compact description string for an action request body.
 *
 * @param {object} body - Action payload.
 * @returns {string} description suitable for logging.
 */
function getActionDescription(body) {
  const parts = [`action=${body.action}`, `path=${body.path}`];

  if (body.uid !== undefined) {
    parts.push(`uid=${body.uid}`);
  }

  if (body.title !== undefined) {
    parts.push(`title=${JSON.stringify(body.title)}`);
  }

  if (body.enabled !== undefined) {
    parts.push(`enabled=${body.enabled}`);
  }

  return parts.join(' ');
}

/**
 * logAction
 *
 * Append a message to the action log UI.
 *
 * @param {string} message - Message to display.
 * @param {string} [type='info'] - Log type: 'info', 'warning', or 'error'.
 */
function logAction(message, type = 'info') {
  const log = document.getElementById('action-log');
  if (!log) {
    return;
  }

  const entry = document.createElement('div');
  entry.innerText = message;
  entry.style.marginBottom = '4px';
  entry.style.whiteSpace = 'pre-wrap';

  if (type === 'error') {
    entry.style.color = '#b00';
  } else if (type === 'warning') {
    entry.style.color = '#b57900';
  } else {
    entry.style.color = '#333';
  }

  log.appendChild(entry);
  log.scrollTop = log.scrollHeight;
}

/**
 * clearActionLog
 *
 * Remove all existing entries from the action log UI.
 */
function clearActionLog() {
  const log = document.getElementById('action-log');
  if (log) {
    log.innerHTML = '';
  }
}

/**
 * scan
 *
 * Start a two-step scan for MKV files under the provided path.
 * First request `/api/list` to build a file list and show progress.
 * Then fetch metadata for each file via `/api/info` and rebuild the table.
 */
async function scan() {
  const path = document.getElementById('path').value;

  // Require a scan path before continuing.
  if (!path) {
    alert('enter path');
    return;
  }

  resetCancel();
  const cancelBtn = document.getElementById('btn-cancel');
  if (cancelBtn) {
    cancelBtn.disabled = false;
  }

  // Persist the last-used directory so the UI can restore it later.
  saveLastPath(path);
  document.getElementById('status').innerText = 'Gathering file list...';

  const response = await fetch('/api/list', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });

  const files = await response.json();
  const total = files.length;
  const concurrencyInput = Number(document.getElementById('info-concurrency').value) || 5;
  const maxConcurrency = Math.max(1, Math.min(concurrencyInput, 50));

  const pWrap = document.getElementById('progress');
  const pbar = document.getElementById('pbar');
  const ptext = document.getElementById('ptext');

  pbar.max = total;
  pbar.value = 0;
  ptext.innerText = `0 / ${total}`;

  // Show or hide the scan progress indicator depending on whether files exist.
  if (total > 0) {
    pWrap.style.display = 'block';
  } else {
    pWrap.style.display = 'none';
  }

  document.getElementById('status').innerText = `Loading ${total} files...`;

  // Reset selection and loaded metadata for a fresh scan.
  selectedRows.clear();
  selectedTrack = null;
  selectedCells.clear();
  currentFiles = [];
  lastSelectedIndex = null;
  lastSelectedCell = null;

  let nextIndex = 0;
  let completed = 0;
  const running = new Set();
  let resolveDone;

  const allDone = new Promise((resolve) => {
    resolveDone = resolve;
  });

  function checkCompletion() {
    if (cancelRequested) {
      if (running.size === 0) {
        resolveDone();
      }
    } else if (completed >= total) {
      resolveDone();
    }
  }

  async function loadInfo(taskIndex) {
    const filePath = files[taskIndex];

    try {
      const infoRes = await fetch('/api/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath }),
      });

      if (infoRes.ok) {
        const mi = await infoRes.json();
        mi._status = 'ok';
        mi._index = taskIndex;
        currentFiles.push(mi);
      } else {
        const errorText = await infoRes.text();
        currentFiles.push({
          path: filePath,
          file: filePath.split('/').pop(),
          title: '??',
          tracks: [],
          _status: 'error',
          _error: errorText,
          _index: taskIndex,
        });
      }
    } catch (error) {
      currentFiles.push({
        path: filePath,
        file: filePath.split('/').pop(),
        title: '??',
        tracks: [],
        _status: 'error',
        _error: String(error),
        _index: taskIndex,
      });
    }

    completed += 1;
    pbar.value = completed;
    ptext.innerText = `${completed} / ${total}`;

    const sorted = currentFiles.slice().sort((a, b) => a._index - b._index);
    renderTable(sorted);
    checkCompletion();
  }

  function scheduleNext() {
    if (cancelRequested || nextIndex >= total) {
      checkCompletion();
      return;
    }

    const taskIndex = nextIndex;
    nextIndex += 1;

    const promise = loadInfo(taskIndex).finally(() => {
      running.delete(promise);
      if (!cancelRequested) {
        scheduleNext();
      } else {
        checkCompletion();
      }
    });

    running.add(promise);
  }

  if (total === 0) {
    resolveDone();
  } else {
    const initial = Math.min(maxConcurrency, total);
    for (let i = 0; i < initial; i += 1) {
      scheduleNext();
    }
  }

  await allDone;

  if (cancelRequested) {
    document.getElementById('status').innerText = `Scan cancelled after ${completed} of ${total} files.`;
  } else {
    document.getElementById('status').innerText = 'Done';
  }

  setCancelButtonVisible(false);
  document.getElementById('batch-controls').style.display = currentFiles.length ? 'block' : 'none';
}

/**
 * renderTable
 *
 * Build and display the entire table for the current file metadata list.
 * This clears the previous table and re-creates the header and all rows.
 */
function renderTable(files) {
  const colAudio = [];
  const colSubs = [];

  for (const file of files) {
    for (const track of file.tracks || []) {
      // Group unique column names per track type so the header remains stable.
      if (track.type === 'audio') {
        if (!colAudio.includes(track.name)) {
          colAudio.push(track.name);
        }
      }

      if (track.type === 'subtitles') {
        if (!colSubs.includes(track.name)) {
          colSubs.push(track.name);
        }
      }
    }
  }

  currentColAudio = colAudio;
  currentColSubs = colSubs;

  const thead = document.querySelector('#files thead');
  const tbody = document.querySelector('#files tbody');

  thead.innerHTML = '';
  tbody.innerHTML = '';

  const headerRow = document.createElement('tr');

  const fileHeader = th('File');
  fileHeader.style.cursor = 'pointer';
  fileHeader.addEventListener('click', selectAllRows);
  headerRow.appendChild(fileHeader);

  const titleHeader = th('Title');
  titleHeader.style.cursor = 'pointer';
  titleHeader.addEventListener('click', selectAllRows);
  headerRow.appendChild(titleHeader);

  for (const name of colAudio) {
    const cell = th(`A:${name}`);
    cell.dataset.trackType = 'audio';
    cell.dataset.trackName = name;
    cell.style.cursor = 'pointer';
    cell.addEventListener('click', () => selectColumn('audio', name));
    headerRow.appendChild(cell);
  }

  for (const name of colSubs) {
    const cell = th(`S:${name}`);
    cell.dataset.trackType = 'subtitles';
    cell.dataset.trackName = name;
    cell.style.cursor = 'pointer';
    cell.addEventListener('click', () => selectColumn('subtitles', name));
    headerRow.appendChild(cell);
  }

  thead.appendChild(headerRow);

  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    const row = buildRow(file, index);
    tbody.appendChild(row);
  }
}

/**
 * buildRow
 *
 * Create a table row for a single file record. Attach row and cell event
 * handlers so selection and context menus work correctly.
 */
function buildRow(file, index) {
  const tr = document.createElement('tr');
  tr.dataset.path = file.path;
  tr.dataset.index = String(index);

  // Attach row-wide selection behavior before any cells are added.
  tr.addEventListener('click', (event) => {
    onRowClick(event, index, file.path);
  });

  const fileCell = td(file.file);
  fileCell.title = file.path;
  tr.appendChild(fileCell);

  const titleCell = document.createElement('td');
  titleCell.innerText = file.title || '';

  if (file._status === 'error') {
    const errorNode = document.createElement('div');
    errorNode.style.color = 'red';
    errorNode.style.fontSize = '12px';
    errorNode.innerText = file._error || 'error';
    titleCell.appendChild(document.createElement('br'));
    titleCell.appendChild(errorNode);
  }

  titleCell.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    showTitleMenu(event.pageX, event.pageY, file.path, file.file, file.title);
  });
  tr.appendChild(titleCell);

  for (const name of currentColAudio) {
    const cell = document.createElement('td');
    const track = (file.tracks || []).find(
      (t) => t.type === 'audio' && t.name === name
    );

    if (track) {
      // Render summary markers for default/forced state and show the track id.
      cell.innerText = `${track.default ? 'X' : '_'}${track.forced ? '*' : ''} (${track.id})`;
      cell.dataset.uid = String(track.uid || track.UID || track.uid);
      cell.dataset.trackName = name;
      cell.dataset.trackType = 'audio';
      cell.classList.add('track-cell');

      // Preserve existing selected-cell state when rebuilding rows.
      const key = `${file.path}::audio::${name}`;
      if (selectedCells.has(key)) {
        cell.classList.add('selected-cell');
      }

      cell.addEventListener('click', (event) => {
        event.stopPropagation();
        onCellClick(event, index, file.path, 'audio', name);
      });

      cell.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        showCellMenu(event.pageX, event.pageY, file.path, cell.dataset.uid);
      });
    }

    tr.appendChild(cell);
  }

  for (const name of currentColSubs) {
    const cell = document.createElement('td');
    const track = (file.tracks || []).find(
      (t) => t.type === 'subtitles' && t.name === name
    );

    if (track) {
      cell.innerText = `${track.default ? 'X' : '_'}${track.forced ? '*' : ''} (${track.id})`;
      cell.dataset.uid = String(track.uid || track.UID || track.uid);
      cell.dataset.trackName = name;
      cell.dataset.trackType = 'subtitles';
      cell.classList.add('track-cell');

      const key = `${file.path}::subtitles::${name}`;
      if (selectedCells.has(key)) {
        cell.classList.add('selected-cell');
      }

      cell.addEventListener('click', (event) => {
        event.stopPropagation();
        onCellClick(event, index, file.path, 'subtitles', name);
      });

      cell.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        showCellMenu(event.pageX, event.pageY, file.path, cell.dataset.uid);
      });
    }

    tr.appendChild(cell);
  }

  if (selectedRows.has(file.path)) {
    tr.classList.add('selected-row');
  } else {
    tr.classList.remove('selected-row');
  }

  return tr;
}

/**
 * updateFileInDOM
 *
 * Replace or append a single row in the DOM using fresh metadata.
 * This preserves row and cell selection state.
 */
function updateFileInDOM(info) {
  const index = currentFiles.findIndex((item) => item.path === info.path);

  if (index >= 0) {
    currentFiles[index] = info;
  } else {
    currentFiles.push(info);
  }

  const tbody = document.querySelector('#files tbody');
  const oldRow = Array.from(tbody.children).find(
    (tr) => tr.dataset && tr.dataset.path === info.path
  );

  // Rebuild the row from fresh metadata, keeping the same row index if possible.
  const newRow = buildRow(info, index >= 0 ? index : 0);

  if (oldRow) {
    tbody.replaceChild(newRow, oldRow);
  } else {
    tbody.appendChild(newRow);
  }
}

/**
 * refreshFiles
 *
 * Fetch updated metadata for the provided file paths and update each DOM row.
 */
async function refreshFiles(paths) {
  for (const path of paths) {
    // Refresh a specific file row using the latest server metadata.
    try {
      const response = await fetch('/api/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });

      if (response.ok) {
        const info = await response.json();
        info._status = 'ok';
        updateFileInDOM(info);
      } else {
        const errorText = await response.text();
        updateFileInDOM({
          path,
          file: path.split('/').pop(),
          title: '??',
          tracks: [],
          _status: 'error',
          _error: errorText,
        });
      }
    } catch (error) {
      updateFileInDOM({
        path,
        file: path.split('/').pop(),
        title: '??',
        tracks: [],
        _status: 'error',
        _error: String(error),
      });
    }
  }
}

/**
 * onRowClick
 *
 * Handle row selection behavior: single click, ctrl/cmd toggle, and shift-range.
 */
function onRowClick(event, index, path) {
  const shift = event.shiftKey;

  // Shift-click extends the current selection range.
  // A plain click toggles the clicked row without clearing other selections.
  if (shift && lastSelectedIndex !== null) {
    const start = Math.min(lastSelectedIndex, index);
    const end = Math.max(lastSelectedIndex, index);

    for (let i = start; i <= end; i += 1) {
      const filePath = currentFiles[i] && currentFiles[i].path;

      if (filePath) {
        selectedRows.add(filePath);
      }
    }
  } else {
    if (selectedRows.has(path)) {
      selectedRows.delete(path);
    } else {
      selectedRows.add(path);
    }
    lastSelectedIndex = index;
  }

  document.querySelectorAll('#files tbody tr').forEach((tr) => {
    const filePath = tr.dataset.path;

    if (filePath && selectedRows.has(filePath)) {
      tr.classList.add('selected-row');
    } else {
      tr.classList.remove('selected-row');
    }
  });
}

/**
 * onCellClick
 *
 * Handle cell selection logic.
 *
 * Ctrl/Cmd-click toggles a single cell.
 * Shift-click selects a range in the same column.
 * A plain click selects the current track column.
 */
function onCellClick(event, index, path, type, name) {
  const meta = event.ctrlKey || event.metaKey;
  const shift = event.shiftKey;
  const key = `${path}::${type}::${name}`;

  if (meta) {
    // Ctrl/Cmd-click toggles an individual cell in the multi-select set.
    // This allows building a custom selection across different files/tracks.
    if (selectedCells.has(key)) {
      selectedCells.delete(key);
    } else {
      selectedCells.add(key);
    }

    lastSelectedCell = { index, path, type, name };

    document.querySelectorAll('.track-cell').forEach((cell) => {
      const cellKey = `${cell.closest('tr').dataset.path}::${cell.dataset.trackType}::${cell.dataset.trackName}`;

      if (selectedCells.has(cellKey)) {
        cell.classList.add('selected-cell');
      } else {
        cell.classList.remove('selected-cell');
      }
    });

    onRowClick(event, index, path);
    return;
  }

  if (
    shift &&
    lastSelectedCell &&
    lastSelectedCell.type === type &&
    lastSelectedCell.name === name
  ) {
    // Shift-click within the same column selects a contiguous range of cells.
    const start = Math.min(lastSelectedCell.index, index);
    const end = Math.max(lastSelectedCell.index, index);

    for (let i = start; i <= end; i += 1) {
      const file = currentFiles[i];

      if (!file) {
        continue;
      }

      const cellKey = `${file.path}::${type}::${name}`;
      selectedCells.add(cellKey);
    }

    document.querySelectorAll('.track-cell').forEach((cell) => {
      const cellKey = `${cell.closest('tr').dataset.path}::${cell.dataset.trackType}::${cell.dataset.trackName}`;

      if (selectedCells.has(cellKey)) {
        cell.classList.add('selected-cell');
      } else {
        cell.classList.remove('selected-cell');
      }
    });

    onRowClick(event, index, path);
    return;
  }

  // Plain click toggles the clicked cell in the current selection.
  if (selectedCells.has(key)) {
    selectedCells.delete(key);
  } else {
    selectedCells.add(key);
    lastSelectedCell = { index, path, type, name };
  }

  selectedTrack = null;
  updateSelectedCells();
}

/**
 * selectTrack
 *
 * Select an entire track column for batch operations and clear arbitrary
 * cell selection state.
 */
function selectTrack(type, name) {
  selectedCells.clear();
  selectedTrack = { type, name };

  document.querySelectorAll('.track-cell').forEach((cell) => {
    if (cell.dataset.trackType === type && cell.dataset.trackName === name) {
      cell.classList.add('selected-cell');
    } else {
      cell.classList.remove('selected-cell');
    }
  });
}

/**
 * showCellMenu
 *
 * Display the context menu for a track cell at the requested position.
 */
function showCellMenu(x, y, path, uid) {
  const menu = document.getElementById('cell-menu');

  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.style.display = 'block';

  const setAction = async (actionName, enabled) => {
    menu.style.display = 'none';
    const body = {
      action: actionName,
      path,
      uid: String(uid),
      enabled,
    };

    const result = await fetchAction(body);

    if (!result.ok) {
      alert(`Action failed: ${result.error || 'unknown'}`);
    } else {
      await refreshFiles([path]);
    }
  };

  document.getElementById('cm-enable-default').onclick = () => setAction('setDefault', true);
  document.getElementById('cm-disable-default').onclick = () => setAction('setDefault', false);
  document.getElementById('cm-enable-forced').onclick = () => setAction('setForced', true);
  document.getElementById('cm-disable-forced').onclick = () => setAction('setForced', false);
}

document.addEventListener('click', () => {
  const cellMenu = document.getElementById('cell-menu');
  const titleMenu = document.getElementById('title-menu');

  if (cellMenu) {
    cellMenu.style.display = 'none';
  }

  if (titleMenu) {
    titleMenu.style.display = 'none';
  }
});

/**
 * showTitleMenu
 *
 * Display the title context menu with both a prompt-based title entry and
 * a filename-to-title shortcut.
 */
function showTitleMenu(x, y, path, fileName, currentTitle) {
  const menu = document.getElementById('title-menu');
  const baseName = fileName.replace(/\.[^/.]+$/, '');
  const promptValue = currentTitle || baseName;

  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.style.display = 'block';

  document.getElementById('tm-title-file').onclick = async () => {
    menu.style.display = 'none';
    const result = await fetchAction({ action: 'setTitle', path, title: baseName });

    if (!result.ok) {
      alert(`Title action failed: ${result.error || 'unknown'}`);
    } else {
      await refreshFiles([path]);
    }
  };

  document.getElementById('tm-title-set').onclick = async () => {
    menu.style.display = 'none';
    const title = prompt('Enter new title for this file:', promptValue);

    if (title === null) {
      return;
    }

    const result = await fetchAction({ action: 'setTitle', path, title });

    if (!result.ok) {
      alert(`Title action failed: ${result.error || 'unknown'}`);
    } else {
      await refreshFiles([path]);
    }
  };
}

/**
 * setNoSelect
 *
 * Toggle the UI helper class used to disable text selection while
 * the user is holding modifier keys during multi-select operations.
 *
 * @param {boolean} enabled - True to disable text selection.
 */
function setNoSelect(enabled) {
  if (enabled) {
    document.body.classList.add('noselect');
  } else {
    document.body.classList.remove('noselect');
  }
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Shift' || event.key === 'Control' || event.key === 'Meta') {
    setNoSelect(true);
  }
});

document.addEventListener('keyup', (event) => {
  if (event.key === 'Shift' || event.key === 'Control' || event.key === 'Meta') {
    setNoSelect(false);
  }
});

window.addEventListener('blur', () => {
  setNoSelect(false);
});

/**
 * fetchAction
 *
 * Call the server `/api/action` endpoint with a JSON body and return the parsed
 * JSON response.
 */
async function fetchAction(body) {
  const requestDesc = getActionDescription(body);

  try {
    const response = await fetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const result = await response.json();
    const message = `${requestDesc}: ${result.ok ? 'OK' : `ERROR ${result.error || 'unknown'}`}`;

    logAction(message, result.ok ? 'info' : 'error');
    return result;
  } catch (error) {
    const message = `${requestDesc}: ERROR ${String(error)}`;
    logAction(message, 'error');
    return { ok: false, error: String(error) };
  }
}

/**
 * fetchVersion
 *
 * Load the current server version from /api/version and display it in the UI.
 */
async function fetchVersion() {
  const el = document.getElementById('version');
  if (!el) {
    return;
  }

  try {
    const response = await fetch('/api/version');
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const version = (await response.text()).trim();
    el.innerText = version ? `${version}` : 'version unknown';
  } catch (error) {
    el.innerText = 'version unavailable';
    console.warn('Failed to load version:', error);
  }
}

/**
 * Batch progress helpers
 *
 * beginBatch / stepBatch / endBatch control the progress indicator shown while
 * batch operations execute.
 */
/**
 * beginBatch
 *
 * Show the top progress bar and freeze batch controls while
 * a batch operation is running.
 *
 * @param {number} total - Total number of batch steps.
 */
function beginBatch(total) {
  setTopProgress(total, 0, `Batch running: 0 / ${total}`);

  document.querySelectorAll('#batch-controls button').forEach((button) => {
    button.disabled = true;
  });
}

/**
 * stepBatch
 *
 * Advance the top progress bar by one completed step.
 *
 * @param {number} current - Number of completed tasks.
 * @param {number} total - Total number of tasks.
 */
function stepBatch(current, total) {
  setTopProgress(total, current, `Batch running: ${current} / ${total}`);
}

/**
 * endBatch
 *
 * Hide the top progress bar and re-enable the batch controls
 * after a batch operation completes.
 */
function endBatch() {
  hideTopProgress();

  document.querySelectorAll('#batch-controls button').forEach((button) => {
    button.disabled = false;
  });
}

/**
 * applySingleAction
 *
 * Apply a single action to one target and refresh the affected row.
 */
async function applySingleAction(act, path, track) {
  const body = { action: act, path };

  if (track) {
    body.uid = String(track.uid);
    body.enabled = !track.default;
  }

  if (act === 'setTitle') {
    const title = prompt('Enter new title (empty → file base):');

    if (title === null) {
      return;
    }

    body.title = title || '';
  }

  const result = await fetchAction(body);

  if (!result.ok) {
    alert(`Action failed: ${result.error || 'unknown'}`);
  } else {
    await refreshFiles([path]);
  }
}

/**
 * applyBatch
 *
 * Execute a batch of operations either on selected cells or on a selected
 * column and selected rows.
 */
async function applyBatch(actionName, arg) {
  resetCancel();
  // Prepare the list of tasks that will be executed in batch.
  const tasks = [];

  if (actionName === 'setTitle') {
    // Title updates apply to whole files, not individual track cells.
    const useFilename = arg && arg.useFilename === true;
    const titleValue = arg && typeof arg.title === 'string' ? arg.title : '';
    let paths = [];

    if (selectedCells.size > 0) {
      paths = Array.from(new Set(Array.from(selectedCells).map((key) => key.split('::')[0])));
    } else {
      paths = Array.from(selectedRows);
    }

    if (paths.length === 0) {
      alert('Select rows to apply the batch operation.');
      return;
    }

    for (const path of paths) {
      const filename = path.split('/').pop() || path;
      const baseName = filename.replace(/\.[^/.]+$/, '');
      tasks.push({
        path,
        body: {
          action: 'setTitle',
          path,
          title: useFilename ? baseName : titleValue,
        },
      });
    }
  } else {
    // Track state changes can be applied either by explicit per-cell selection
    // or by selecting a whole column and a set of rows.
    if (selectedCells.size > 0) {
      for (const key of selectedCells) {
        const [path, type, name] = key.split('::');
        const file = currentFiles.find((item) => item.path === path);

        if (!file) {
          continue;
        }

        const track = (file.tracks || []).find(
          (t) => t.type === type && t.name === name
        );

        if (!track) {
          continue;
        }

        tasks.push({
          path,
          body: {
            action: actionName,
            path,
            uid: String(track.uid || track.UID || track.uid),
            enabled: Boolean(arg),
          },
        });
      }
    } else {
      if (!selectedTrack) {
        alert('Select a track column first by clicking a track cell.');
        return;
      }

      if (selectedRows.size === 0) {
        alert('Select rows to apply the batch operation.');
        return;
      }

      for (const path of selectedRows) {
        const file = currentFiles.find((item) => item.path === path);

        if (!file) {
          continue;
        }

        const track = (file.tracks || []).find(
          (t) => t.type === selectedTrack.type && t.name === selectedTrack.name
        );

        if (!track) {
          continue;
        }

        tasks.push({
          path,
          body: {
            action: actionName,
            path,
            uid: String(track.uid || track.UID || track.uid),
            enabled: Boolean(arg),
          },
        });
      }
    }
  }

  if (tasks.length === 0) {
    alert('No jobs to run.');
    return;
  }

  // Execute all prepared batch tasks sequentially and show progress.
  beginBatch(tasks.length);
  const failed = [];
  const processedPaths = [];

  for (let i = 0; i < tasks.length; i += 1) {
    if (cancelRequested) {
      document.getElementById('status').innerText = `Batch cancelled after ${i} of ${tasks.length} tasks.`;
      break;
    }

    const task = tasks[i];

    try {
      const result = await fetchAction(task.body);

      if (!result.ok) {
        failed.push({ task, error: result.error });
      }
    } catch (error) {
      failed.push({ task, error: String(error) });
    }

    processedPaths.push(task.path);
    stepBatch(i + 1, tasks.length);
  }

  endBatch();

  setCancelButtonVisible(false);

  const paths = Array.from(new Set(processedPaths));
  if (paths.length) {
    await refreshFiles(paths);
  }

  if (failed.length) {
    alert(`Some operations failed: ${failed.length}`);
  }
}

document.getElementById('btn-enable-default').addEventListener('click', () => {
  applyBatch('setDefault', true);
});

document.getElementById('btn-disable-default').addEventListener('click', () => {
  applyBatch('setDefault', false);
});

document.getElementById('btn-enable-forced').addEventListener('click', () => {
  applyBatch('setForced', true);
});

document.getElementById('btn-disable-forced').addEventListener('click', () => {
  applyBatch('setForced', false);
});

document.getElementById('btn-settitle').addEventListener('click', async () => {
  if (selectedRows.size === 0) {
    alert('Select rows first');
    return;
  }

  resetCancel();
  await applyBatch('setTitle', { useFilename: true });
});

document.getElementById('btn-cancel').addEventListener('click', requestCancel);
document.getElementById('btn-clear-log').addEventListener('click', clearActionLog);

document.getElementById('scan').addEventListener('click', scan);

fetchVersion();

/**
 * th
 *
 * Create a table header cell with the specified text content.
 *
 * @param {string} text - Header text.
 * @returns {HTMLTableCellElement}
 */
function th(text) {
  const element = document.createElement('th');
  element.innerText = text;
  return element;
}

/**
 * td
 *
 * Create a table cell with the specified text content.
 *
 * @param {string} text - Cell text.
 * @returns {HTMLTableCellElement}
 */
function td(text) {
  const element = document.createElement('td');
  element.innerText = text;
  return element;
}
