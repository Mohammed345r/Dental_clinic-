Example of the tooth chart (odontogram) screen in the clinic web app, in Arabic RTL: patient, jaw switch, the full FDI chart, the status picker and save.

Use it whenever a dentist records the state of teeth. The consumer provides the patient (name, record number), each tooth's status by FDI number, the selected tooth, the last visit date and notes.

- The chart is the real jaw image (`assets/Odontogram/jaw-occlusal.jpg`, 28 teeth, numbered in FDI, patient's right on the viewer's left), shared with the dashboard, the patient app and the website. Statuses are painted onto each tooth.
- Five statuses, each with its tooth icon (`assets/Odontogram/st-*.png`) and a word: healthy, filling (amalgam grey on the occlusal surface), root canal (violet tint, dashed outline), extracted (gum colour, red ✕), crown (gold). The selected tooth has a `primary` outline and a number tag; in the dashboard and app the tooth being treated now also glows, treated teeth are tinted green, planned ones have a dashed `sky` outline, and teeth needing work are tinted red.
- The status picker is a radio list; the chosen row is `brand` with a `primary` radio, and a note under it says in words what will be recorded on which tooth.
- One `primary` button saves; Print is an outline button. The jaw switch is a segmented control with the chosen jaw in `primary`.
