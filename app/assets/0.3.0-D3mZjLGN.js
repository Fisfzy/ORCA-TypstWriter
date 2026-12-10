var e={version:1,id:`@preview/master-piece-ntnu:0.3.0`,names:{"maybe-sans-serif":{kind:`function`,params:[{name:`style`,positional:!0,required:!0}]},"months-no":{kind:`value`,value:`(
  "Januar",
  "Februar",
  "Mars",
  "April",
  "Mai",
  "Juni",
  "Juli",
  "August",
  "September",
  "Oktober",
  "November",
  "Desember",
)`},t:{kind:`function`,params:[{name:`key`,positional:!0,required:!0}]},"thesis-type-keys":{kind:`value`,value:`(
  project: "project-report",
  bachelor: "bachelors-thesis",
  master: "masters-thesis",
  phd: "phd-thesis",
)`},"bar-height":{kind:`value`,block:!1,value:`75mm`},"bar-inset":{kind:`value`,block:!1,value:`5mm`},"left-margin":{kind:`value`,block:!1,value:`60mm`},"bar-width":{kind:`value`,block:!1,value:`30mm`},"bar-stroke":{kind:`function`,params:[{name:`bar-color`,positional:!0,required:!0}]},"ntnu-logo-replacement":{kind:`value`,block:!1,prints:`NTNU | Kunnskap for en bedre verden`,value:`[NTNU | Kunnskap for en bedre verden]`},"front-cover":{kind:`function`,params:[{name:`title`,named:!0,default:`"Example Title in Primary Language"`,content:!0,role:`text`},{name:`subtitle`,named:!0,default:`"Example Subtitle in Primary Language"`,content:!0,role:`text`},{name:`authors`,named:!0,default:`("Peter Grey", "Joan Yellow")`},{name:`supervisors`,named:!0,default:`("Molly Salmon", "Alistair Orange")`},{name:`degree-name`,named:!0,default:`"Example degree name"`,content:!0,role:`text`},{name:`faculty`,named:!0,default:`"Example faculty"`,content:!0,role:`text`},{name:`department`,named:!0,default:`"Example department"`,content:!0,role:`text`},{name:`level`,named:!0,default:`"master"`},{name:`date`,named:!0,default:`datetime.today()`},{name:`lang`,named:!0,default:`"en"`},{name:`cover-color`,named:!0,default:`rgb("#8DA7CF")`},{name:`logo`,named:!0,default:`none`},{name:`style`,positional:!0,required:!0}],block:!0},"back-cover":{kind:`function`,params:[{name:`year`,named:!0,default:`2026`},{name:`logo`,named:!0,default:`none`},{name:`cover-color`,named:!0,default:`rgb("#8DA7CF")`},{name:`style`,positional:!0,required:!0}],block:!0},"join-names":{kind:`function`,params:[{name:`names`,positional:!0,required:!0}]},"title-page":{kind:`function`,params:[{name:`title`,named:!0,default:`"Example Title in Primary Language"`,content:!0,role:`text`},{name:`subtitle`,named:!0,default:`"Example Subtitle in Primary Language"`,content:!0,role:`text`},{name:`authors`,named:!0,default:`("Newt Yellow", "Bellatrix Green")`},{name:`supervisors`,named:!0,default:`("Minerva Red", "Filius Blue")`},{name:`degree-name`,named:!0,default:`"Example degree name"`,content:!0,role:`text`},{name:`faculty`,named:!0,default:`"Example faculty"`,content:!0,role:`text`},{name:`department`,named:!0,default:`"Example department"`,content:!0,role:`text`},{name:`level`,named:!0,default:`"master"`},{name:`date`,named:!0,default:`datetime.today()`},{name:`lang`,named:!0,default:`"en"`},{name:`logo`,named:!0,default:`none`},{name:`style`,positional:!0,required:!0}],block:!0},"copyright-page":{kind:`function`,params:[{name:`year`,named:!0,default:`2026`,content:!0,role:`text`},{name:`authors`,named:!0,default:`("Astronaut Boulder", "Cat Dog")`},{name:`publisher`,named:!0,default:`"NTNU"`,content:!0,role:`text`}],block:!0},"localized-abstract":{kind:`function`,params:[{name:`lang`,named:!0,default:`"en"`},{name:`abstract-heading`,named:!0,default:`none`,content:!0,role:`text`},{name:`keywords-heading`,named:!0,default:`none`,content:!0,role:`text`},{name:`keywords`,named:!0,default:`("Magic", "Wonder")`},{name:`body`,positional:!0,required:!0}],block:!0},"signed-acknowledgements":{kind:`function`,params:[{name:`city`,named:!0,default:`"Trondheim"`,content:!0,role:`text`},{name:`date`,named:!0,default:`datetime.today()`},{name:`authors`,named:!0,default:`("Gary Lose", "Harriet Lung")`},{name:`body`,positional:!0,required:!0}],block:!0},indices:{kind:`value`,block:!0},"extra-preamble":{kind:`function`,params:[{name:`title`,named:!0,default:`"Additional Preamble"`,content:!0,role:`text`},{name:`body`,positional:!0,required:!0}],block:!0},"ntnu-blue":{kind:`value`,value:`rgb("#00509e")`},header:{kind:`function`,params:[{name:`style`,positional:!0,required:!0}],block:!0},footer:{kind:`function`,params:[{name:`style`,positional:!0,required:!0}],block:!0},"global-setup":{kind:`function`,params:[{name:`style`,positional:!0,required:!0},{name:`alternating-margins`,positional:!0,required:!0},{name:`body`,positional:!0,required:!0}]},"styled-body":{kind:`function`,params:[{name:`style`,positional:!0,required:!0},{name:`body`,positional:!0,required:!0}]},"setup-appendices":{kind:`function`,params:[{name:`body`,positional:!0,required:!0}]},"assert-arg-type":{kind:`function`,params:[{name:`name`,positional:!0,required:!0},{name:`value`,positional:!0,required:!0},{name:`schema`,positional:!0,required:!0}]},"extract-name":{kind:`function`,params:[{name:`person`,positional:!0,required:!0}]},"get-one-liner":{kind:`function`,params:[{name:`lang`,positional:!0,required:!0},{name:`info`,positional:!0,required:!0}]},z:{kind:`module`,from:`@preview/valkyrie:0.2.2`},"z-arbitrarily-keyed-dict":{kind:`function`,params:[{name:`name`,positional:!0,required:!0},{name:`k-schema`,positional:!0,required:!0},{name:`v-schema`,positional:!0,required:!0},{name:`require-keys`,named:!0,default:`()`},{name:`assertions`,named:!0,default:`()`},{name:`args`,variadic:!0}]},"z-matches-regex":{kind:`function`,params:[{name:`pattern`,positional:!0,required:!0},{name:`message`,positional:!0,required:!0}]},"master-piece-ntnu":{kind:`function`,params:[{name:`primary-lang`,named:!0,default:`"en"`,part:`title`},{name:`localized-info`,named:!0,default:`(
    en: (
      title: "Hoping Nobody Hacks You",
      subtitle: "Security by optimism and prayer",
      abstract: lorem(300),
      keywords: ("Ctrl+C", "Ctrl+V", "Imposter Syndrome"),
    ),
    no: (
      title: "Hvordan Skrive Ubrukelige Commit-Meldinger",
      subtitle: "git commit -m 'endringer'",
      abstract: lorem(300),
      keywords: ("Ctrl+C", "Ctrl+V", "Imposter Syndrome"),
    ),
  )`},{name:`authors`,named:!0,default:`(
    (
      first-name: "John",
      last-names: "Doe",
      email: "john.doe@example.com",
      user-id: "jod",
      faculty: "Faculty of Educated Guesses",
      department: "Department of Applied Guesswork",
    ),
    (
      first-name: "Jane",
      last-names: "Doe",
    ),
  )`},{name:`supervisors`,named:!0,default:`(
    (
      first-name: "Alice",
      last-names: "Smith",
      email: "alice@example.com",
      user-id: "alice",
      faculty: "Faculty of Impossible Expectations",
      department: "Department of Loyal Supervision",
    ),
    (
      first-name: "Bob",
      last-names: "Jones",
      email: "bob@example.com",
      external-org: "Selskap AS",
    ),
  )`},{name:`degree`,named:!0,default:`(
    code: "MTEG",
    name: "Master's Program, Educated Guesses",
    kind: "Master of Unapplied Sciences",
    level: "master",
  )`},{name:`faculty`,named:!0,default:`"Faculty of Turning It Off and On Again"`,content:!0,role:`text`},{name:`department`,named:!0,default:`"Department of Loyal Supervision"`,content:!0,role:`text`},{name:`cover`,named:!0,default:`(
    // Whether to generate a cover page at all. Note that for the official submission,
    // NTNU will automatically generate a cover page, so this should probably be disabled
    // before submitting.
    enable: true,

    // Colour of rectangle to be used on the front cover.
    // Should either be none, or a "color" element.
    color: rgb("#8DA7CF"),
  )`},{name:`logo`,named:!0,default:`none`},{name:`alternating-margins`,named:!0,default:`true`},{name:`acknowledgements`,named:!0,default:`{
    par(lorem(100))
    par(lorem(150))
  }`},{name:`extra-preambles`,named:!0,default:`()`},{name:`doc-date`,named:!0,default:`datetime.today()`,part:`date`},{name:`doc-city`,named:!0,default:`"Trondheim"`,content:!0,role:`text`},{name:`doc-extra-keywords`,named:!0,default:`("master thesis",)`,part:`keywords`},{name:`style`,named:!0,default:`(:)`},{name:`body`,positional:!0,required:!0}],block:!0}},reexports:{"@preview/tiptoe:0.4.0":[`line`,`stealth`],"@preview/headcount:0.1.1":[`dependent-numbering`],"@preview/hydra:0.6.3":[`hydra`],"@preview/codly:1.3.0":`*`,"@preview/codly-languages:0.1.1":`*`,"@preview/equate:0.3.3":[`equate`]}};export{e as default};