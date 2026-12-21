// Entry of the separate sender-page bundle (`secrets.html`, served only at /secrets/:id with its own CSP). It shares
// no code with the app: no React, no markdown, no app shell.
import { call } from './api';
import { channelIdFrom, mount } from './page';
import './secrets.css';

void mount(document.getElementById('app')!, { call, channelId: channelIdFrom(window.location.pathname) });
