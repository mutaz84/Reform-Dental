/* user-menu.js - clicking the signed-in name/role in the right rail opens a small
   menu with "Switch user" and "Log out". */
(function () {
    'use strict';

    var MENU_ID = 'rdUserQuickMenu';

    function injectStyles() {
        if (document.getElementById('rdUserQuickMenuStyles')) return;
        var style = document.createElement('style');
        style.id = 'rdUserQuickMenuStyles';
        style.textContent = [
            '#displayUserName.rd-user-clickable, #currentRole.rd-user-clickable { cursor: pointer; }',
            '#displayUserName.rd-user-clickable:hover { text-decoration: underline; }',
            '#' + MENU_ID + ' { position: fixed; z-index: 10050; min-width: 170px; background: var(--card-bg, #fff);',
            '  border: 1px solid var(--border-color, #e2e8f0); border-radius: 10px; box-shadow: 0 8px 24px rgba(15,23,42,.14);',
            '  padding: 4px; font-family: Manrope, "Segoe UI", system-ui, sans-serif; }',
            '#' + MENU_ID + ' button { display: flex; align-items: center; gap: 10px; width: 100%; padding: 8px 10px;',
            '  background: none; border: 0; border-radius: 8px; font-size: 12.5px; font-weight: 600; color: var(--text-primary, #0f172a);',
            '  cursor: pointer; text-align: left; }',
            '#' + MENU_ID + ' button:hover, #' + MENU_ID + ' button:focus-visible { background: #e7f1f4; outline: none; }',
            '#' + MENU_ID + ' button i { width: 16px; text-align: center; font-size: 12px; }',
            '#' + MENU_ID + ' .rd-um-head { padding: 6px 10px 8px; border-bottom: 1px solid var(--border-color, #e2e8f0); margin-bottom: 4px; }',
            '#' + MENU_ID + ' .rd-um-name { font-size: 12.5px; font-weight: 700; color: var(--text-primary, #0f172a); }',
            '#' + MENU_ID + ' .rd-um-email { font-size: 11px; color: var(--text-secondary, #64748b); word-break: break-all; }',
            '.hub-logout-section { border-top: 1px solid var(--border-color, #e2e8f0); margin-top: 6px !important; padding-top: 6px !important; }'
        ].join('\n');
        document.head.appendChild(style);
    }

    function closeMenu() {
        var menu = document.getElementById(MENU_ID);
        if (menu) menu.remove();
        document.removeEventListener('mousedown', onOutside, true);
        document.removeEventListener('keydown', onKey, true);
    }

    function onOutside(e) {
        var menu = document.getElementById(MENU_ID);
        if (!menu) return;
        if (menu.contains(e.target)) return;
        if (e.target.closest && e.target.closest('#displayUserName, #currentRole')) return;
        closeMenu();
    }

    function onKey(e) {
        if (e.key === 'Escape') closeMenu();
    }

    function signedInEmail() {
        try {
            var cu = JSON.parse(localStorage.getItem('currentUser') || '{}');
            return cu.username || cu.Username || cu.email || cu.Email || localStorage.getItem('loggedInUser') || '';
        } catch (_) {
            return localStorage.getItem('loggedInUser') || '';
        }
    }

    function openMenu(anchor) {
        closeMenu();
        var nameEl = document.getElementById('displayUserName');
        var menu = document.createElement('div');
        menu.id = MENU_ID;
        menu.setAttribute('role', 'menu');

        var head = document.createElement('div');
        head.className = 'rd-um-head';
        var n = document.createElement('div');
        n.className = 'rd-um-name';
        n.textContent = (nameEl && nameEl.textContent.trim()) || 'Signed in';
        var em = document.createElement('div');
        em.className = 'rd-um-email';
        em.textContent = signedInEmail();
        head.appendChild(n);
        head.appendChild(em);
        menu.appendChild(head);

        function item(icon, color, label, fn) {
            var b = document.createElement('button');
            b.type = 'button';
            b.setAttribute('role', 'menuitem');
            b.innerHTML = '<i class="fas ' + icon + '" style="color:' + color + '"></i><span></span>';
            b.querySelector('span').textContent = label;
            b.addEventListener('click', function () { closeMenu(); fn(); });
            menu.appendChild(b);
            return b;
        }

        var first = item('fa-user-friends', '#0ea5a4', 'Switch user', function () {
            if (typeof window.switchUser === 'function') window.switchUser();
            else if (typeof window.logout === 'function') window.logout();
        });
        item('fa-sign-out-alt', '#ef4444', 'Log out', function () {
            if (typeof window.logout === 'function') window.logout();
        });

        document.body.appendChild(menu);

        // Place under the name, kept inside the window
        var r = anchor.getBoundingClientRect();
        var mw = menu.offsetWidth, mh = menu.offsetHeight;
        var left = Math.min(Math.max(8, r.left + r.width / 2 - mw / 2), window.innerWidth - mw - 8);
        var top = r.bottom + 6;
        if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
        menu.style.left = left + 'px';
        menu.style.top = top + 'px';

        setTimeout(function () {
            document.addEventListener('mousedown', onOutside, true);
            document.addEventListener('keydown', onKey, true);
        }, 0);
        try { first.focus(); } catch (_) {}
    }

    function onNameClick(e) {
        e.preventDefault();
        e.stopPropagation();
        if (document.getElementById(MENU_ID)) { closeMenu(); return; }
        openMenu(document.getElementById('displayUserName') || e.currentTarget);
    }

    function wire() {
        ['displayUserName', 'currentRole'].forEach(function (id) {
            var el = document.getElementById(id);
            if (!el || el.dataset.rdUserMenu === '1') return;
            el.dataset.rdUserMenu = '1';
            el.classList.add('rd-user-clickable');
            el.setAttribute('role', 'button');
            el.setAttribute('tabindex', '0');
            el.setAttribute('aria-haspopup', 'menu');
            el.addEventListener('click', onNameClick);
            el.addEventListener('keydown', function (e) {
                if (e.key === 'Enter' || e.key === ' ') onNameClick(e);
            });
        });
    }

    // "Log out" at the bottom of the My Hub tab
    function ensureHubLogout() {
        if (document.getElementById('hubLogoutNavItem')) return;
        var panel = document.getElementById('urrMenuPanel');
        if (!panel) return;
        var sections = panel.querySelectorAll('.nav-section');
        if (!sections.length) return;
        var last = sections[sections.length - 1];
        var wrap = document.createElement('div');
        wrap.className = 'nav-section hub-logout-section';
        wrap.setAttribute('data-section', 'hub-logout');
        var a = document.createElement('a');
        a.href = '#';
        a.id = 'hubLogoutNavItem';
        a.className = 'nav-item';
        a.innerHTML = '<i class="fas fa-sign-out-alt" style="color:#ef4444"></i><span>Log out</span>';
        a.addEventListener('click', function (e) {
            e.preventDefault();
            if (typeof window.logout === 'function') window.logout();
        });
        wrap.appendChild(a);
        last.parentNode.insertBefore(wrap, last.nextSibling);
    }

    function init() {
        injectStyles();
        wire();
        ensureHubLogout();
        // The profile block is moved into the right rail after load; re-check briefly.
        var tries = 0;
        var t = setInterval(function () {
            wire();
            ensureHubLogout();
            if (++tries > 20) clearInterval(t);
        }, 500);
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
