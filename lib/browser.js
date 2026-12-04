/**
 * One controllable Chrome page behind the browser tools and the sidebar panel.
 *
 * The browser is launched with a dedicated profile and a debugging port of the
 * OS's choosing; the DevTools socket is the only channel, so no extra npm
 * dependency is needed. Every action is a real user-level input event or
 * protocol command, which keeps React state, focus, and form validation in play.
 *
 * The implementation is split by responsibility under lib/session/. This file
 * owns the public class identity and composes the behaviour modules onto its
 * prototype, so imports from this path keep working unchanged.
 * @module dsh-browser-cockpit/lib/browser
 */

import { BrowserSession } from './browser-session.js'
import { StateMethods } from './session/state.js'
import { NavigationMethods } from './session/navigation.js'
import { InspectionMethods } from './session/inspection.js'
import { InteractionMethods } from './session/interaction.js'
import { InputMethods } from './session/input.js'
import { DisplayMethods } from './session/display.js'
import { DataMethods } from './session/data.js'
import { NetworkMethods } from './session/network.js'
import { LifecycleMethods } from './session/lifecycle.js'
import { EventMethods } from './session/events.js'
import { DomMethods } from './session/dom.js'
import { redactTokenAddress } from './security.js'

const BEHAVIOUR = [
  StateMethods,
  NavigationMethods,
  InspectionMethods,
  InteractionMethods,
  InputMethods,
  DisplayMethods,
  DataMethods,
  NetworkMethods,
  LifecycleMethods,
  EventMethods,
  DomMethods,
]

for (const Methods of BEHAVIOUR) {
  const descriptors = Object.getOwnPropertyDescriptors(Methods.prototype)
  // The constructor must stay BrowserSession, not the last partial class.
  delete descriptors.constructor
  Object.defineProperties(BrowserSession.prototype, descriptors)
}

export { BrowserSession, redactTokenAddress }
export { normalizeUrl, resolveBrowserPath, screenshotFileName, screenshotPath, pruneScreenshots } from './session/helpers.js'
