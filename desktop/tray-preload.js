const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  document.body.onmouseenter = () => ipcRenderer.send('hover', true);
  document.body.onmouseleave = () => ipcRenderer.send('hover', false);
  document.querySelector('#ignore').onclick = () => ipcRenderer.send('ignore');
  document.querySelector('#all').onclick = () => ipcRenderer.send('select');
  ipcRenderer.on('summaries', (_, list) => {
    document.querySelector('span').textContent = list.length + ' 条未读';
    document.querySelector('main').replaceChildren(...list.map(item => {
      const row = document.createElement('button');
      const time = document.createElement('time');
      time.textContent = new Date(item.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
      const title = document.createElement('strong');
      title.textContent = item.title;
      const body = document.createElement('small');
      body.textContent = item.body;
      row.append(time, title, body);
      row.onclick = () => ipcRenderer.send('select', item.id);
      return row;
    }));
  });
});
