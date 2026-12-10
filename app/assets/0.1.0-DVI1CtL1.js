var e={version:1,id:`@preview/lyceum:0.1.0`,names:{"meta-parse":{kind:`function`,params:[{name:`meta`,positional:!0,required:!0}]},FMT:{kind:`function`,params:[{name:`w`,positional:!0,required:!0},{name:`size`,named:!0,default:`12pt`}],block:!1,prints:``},"FRONT-MATTER":{kind:`function`,params:[{name:`title`,named:!0,default:`(
    title: "Default Lyceum Title",
    subtitle: "A Default Exposition",
    sep: " \\u{2014} ",
    short: "Default",
  )`},{name:`authors`,named:!0,default:`(
    (
      preffix: "Dr.",
      given-name: "Lyceum",
      name: "Default",
      suffix: "Jr.",
      email: "default@organized.org",
      affiliation: "Organized Organization",
      location: "Foo City, Bar Country",
    ),
  )`},{name:`editors`,named:!0,default:`(
    (
      preffix: "Dr.",
      given-name: "Erudit",
      name: "Wise",
      suffix: "FRS",
    ),
  )`},{name:`publisher`,named:!0,default:`"Default Lyceum Publisher"`},{name:`location`,named:!0,default:`"Default City, Lyceum Country"`},{name:`affiliated`,named:!0,default:`(
    illustrator: (
      "Alfreda D. Ballew",
      "Jim M. McKinnis",
    ),
    organizer: "Nicholas D. Gladstone",
  )`},{name:`keywords`,named:!0,default:`("lyceum", "default")`},{name:`date`,named:!0,default:`auto`},{name:`page-size`,named:!0,default:`(width: 155mm, height: 230mm)`},{name:`page-margin`,named:!0,default:`(inside: 30mm, rest: 25mm)`},{name:`page-binding`,named:!0,default:`left`},{name:`page-fill`,named:!0,default:`color.hsl(45deg, 15%, 85%)`},{name:`text-font`,named:!0,default:`("EB Garamond", "Libertinus Serif")`},{name:`text-size`,named:!0,default:`12pt`},{name:`lang-name`,named:!0,default:`"en"`},{name:`par-indent`,named:!0,default:`12mm`},{name:`front-matter-material`,positional:!0,required:!0,role:`text`}],block:!0,prints:`Default Lyceum Ti­ tle A Default Exposition Default, Lyceum Organized Organization default@organized.org Foo City, Bar Country Default Lyceum Publisher, Default City, Lyceum Country 2026-11-02 {front-matter-material} iv`},"BODY-MATTER":{kind:`function`,params:[{name:`text-size`,positional:!0,required:!0},{name:`lang-chapter`,positional:!0,required:!0,content:!0,role:`text`},{name:`ship-part-page`,named:!0,default:`true`},{name:`body-matter-material`,positional:!0,required:!0,role:`text`}],block:!0,prints:`Main Part {body-matter-material} 2`},APPENDIX:{kind:`function`,params:[{name:`text-size`,positional:!0,required:!0},{name:`lang-appendix`,positional:!0,required:!0,content:!0,role:`text`},{name:`ship-part-page`,named:!0,default:`true`},{name:`appendix-material`,positional:!0,required:!0,role:`text`}],block:!0,prints:`{lang-appendix} {appendix-material} 4`},"BACK-MATTER":{kind:`function`,params:[{name:`text-size`,positional:!0,required:!0},{name:`ship-part-page`,named:!0,default:`true`},{name:`back-matter-material`,positional:!0,required:!0,role:`text`}],block:!0,prints:`Back Part {back-matter-material} 4`}}};export{e as default};